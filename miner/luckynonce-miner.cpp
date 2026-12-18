// SPDX-License-Identifier: MIT
/**
 * LuckyNonce Native CPU Miner (C++17 · Stratum v1 over TCP · Core-Pinned)
 *
 * Connects directly to a LuckyNonce Stratum v1 TCP endpoint (e.g. port 3333),
 * automatically joins a shared 15-miner room (0% site fee) using your Bitcoin
 * payout address, precomputes the 64-byte SHA-256 header midstate per job,
 * and hashes across all CPU cores with hardware SHA-256 instructions when
 * available (ARMv8 Crypto / arm_shani on Apple Silicon & ARM64, Intel/AMD SHA-NI
 * on x86-64, or portable scalar fallback) plus OS core-pinning / P-core QoS.
 *
 * Build (macOS / Linux):
 *   c++ -O3 -std=c++17 -mcpu=native -pthread miner/luckynonce-miner.cpp -o miner/luckynonce-miner
 *   (on x86-64 with SHA-NI: c++ -O3 -std=c++17 -march=native -pthread ...)
 */

#if defined(_WIN32)
  #ifndef WIN32_LEAN_AND_MEAN
    #define WIN32_LEAN_AND_MEAN
  #endif
  #include <winsock2.h>
  #include <ws2tcpip.h>
  #include <windows.h>
  #pragma comment(lib, "ws2_32.lib")
  using sock_t = SOCKET;
  static constexpr sock_t INVALID_SOCK = INVALID_SOCKET;
#else
  #include <arpa/inet.h>
  #include <cerrno>
  #include <csignal>
  #include <netdb.h>
  #include <netinet/in.h>
  #include <netinet/tcp.h>
  #include <pthread.h>
  #include <sys/socket.h>
  #include <sys/types.h>
  #include <unistd.h>
  #if defined(__APPLE__)
    #include <mach/mach.h>
    #include <mach/thread_policy.h>
    #include <pthread/qos.h>
  #elif defined(__linux__)
    #include <sched.h>
  #endif
  using sock_t = int;
  static constexpr sock_t INVALID_SOCK = -1;
#endif

#if defined(__aarch64__) && (defined(__ARM_FEATURE_CRYPTO) || defined(__ARM_FEATURE_SHA2))
  #define LN_USE_ARM_SHA2 1
  #include <arm_neon.h>
#elif (defined(__x86_64__) || defined(_M_X64)) && defined(__SHA__) && defined(__SSE4_1__)
  #define LN_USE_X86_SHANI 1
  #include <immintrin.h>
#endif

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iomanip>
#include <iostream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace luckynonce {

static const uint32_t SHA256_K[64] = {
  0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u,
  0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
  0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
  0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
  0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu,
  0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
  0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u,
  0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
  0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
  0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
  0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u,
  0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
  0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u,
  0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
  0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
  0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

static const uint32_t SHA256_IV[8] = {
  0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
  0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u,
};

static inline uint32_t bswap32(uint32_t v) {
#if defined(__GNUC__) || defined(__clang__)
  return __builtin_bswap32(v);
#elif defined(_MSC_VER)
  return _byteswap_ulong(v);
#else
  return ((v & 0xffu) << 24) | ((v & 0xff00u) << 8) | ((v >> 8) & 0xff00u) | ((v >> 24) & 0xffu);
#endif
}

static inline uint32_t read_be32(const uint8_t* p) {
  return (uint32_t(p[0]) << 24) | (uint32_t(p[1]) << 16) | (uint32_t(p[2]) << 8) | uint32_t(p[3]);
}

static inline void write_be32(uint8_t* p, uint32_t v) {
  p[0] = uint8_t(v >> 24);
  p[1] = uint8_t(v >> 16);
  p[2] = uint8_t(v >> 8);
  p[3] = uint8_t(v);
}

static inline void write_le32(uint8_t* p, uint32_t v) {
  p[0] = uint8_t(v);
  p[1] = uint8_t(v >> 8);
  p[2] = uint8_t(v >> 16);
  p[3] = uint8_t(v >> 24);
}

// ---------------------------------------------------------------- SHA-256 Transforms

#if !defined(LN_USE_ARM_SHA2) && !defined(LN_USE_X86_SHANI)
static inline uint32_t rotr32(uint32_t x, uint32_t n) {
  return (x >> n) | (x << (32 - n));
}

static inline void sha256_transform_scalar(uint32_t state[8], const uint32_t w_in[16]) {
  uint32_t w[64];
  for (int i = 0; i < 16; ++i) w[i] = w_in[i];
  for (int i = 16; i < 64; ++i) {
    uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }

  uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
  uint32_t e = state[4], f = state[5], g = state[6], h = state[7];

  for (int i = 0; i < 64; ++i) {
    uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    uint32_t ch = (e & f) ^ ((~e) & g);
    uint32_t temp1 = h + S1 + ch + SHA256_K[i] + w[i];
    uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
    uint32_t temp2 = S0 + maj;
    h = g; g = f; f = e; e = d + temp1;
    d = c; c = b; b = a; a = temp1 + temp2;
  }

  state[0] += a; state[1] += b; state[2] += c; state[3] += d;
  state[4] += e; state[5] += f; state[6] += g; state[7] += h;
}
#endif

#if defined(LN_USE_ARM_SHA2)
static inline void sha256_transform_words(uint32_t state[8], const uint32_t w_in[16]) {
  uint32x4_t s0 = vld1q_u32(state);
  uint32x4_t s1 = vld1q_u32(state + 4);
  uint32x4_t abcd = s0;
  uint32x4_t efgh = s1;

  uint32x4_t w0 = vld1q_u32(w_in + 0);
  uint32x4_t w1 = vld1q_u32(w_in + 4);
  uint32x4_t w2 = vld1q_u32(w_in + 8);
  uint32x4_t w3 = vld1q_u32(w_in + 12);

  auto step4 = [&](uint32x4_t w, int k_off) {
    uint32x4_t wk = vaddq_u32(w, vld1q_u32(SHA256_K + k_off));
    uint32x4_t tmp = abcd;
    abcd = vsha256hq_u32(abcd, efgh, wk);
    efgh = vsha256h2q_u32(efgh, tmp, wk);
  };

  for (int r = 0; r < 48; r += 16) {
    step4(w0, r + 0);
    w0 = vsha256su0q_u32(w0, w1);
    w0 = vsha256su1q_u32(w0, w2, w3);

    step4(w1, r + 4);
    w1 = vsha256su0q_u32(w1, w2);
    w1 = vsha256su1q_u32(w1, w3, w0);

    step4(w2, r + 8);
    w2 = vsha256su0q_u32(w2, w3);
    w2 = vsha256su1q_u32(w2, w0, w1);

    step4(w3, r + 12);
    w3 = vsha256su0q_u32(w3, w0);
    w3 = vsha256su1q_u32(w3, w1, w2);
  }

  step4(w0, 48);
  step4(w1, 52);
  step4(w2, 56);
  step4(w3, 60);

  vst1q_u32(state, vaddq_u32(s0, abcd));
  vst1q_u32(state + 4, vaddq_u32(s1, efgh));
}
static constexpr const char* HASH_BACKEND_NAME = "arm_shani";
#elif defined(LN_USE_X86_SHANI)
static inline void sha256_transform_words(uint32_t state[8], const uint32_t w_in[16]) {
  // Intel SHA-NI stores state0 = {c, d, g, h}? Actually {e, f, a, b} in _mm_shuffle order.
  __m128i tmp = _mm_shuffle_epi32(_mm_loadu_si128(reinterpret_cast<const __m128i*>(state)), 0xB1);     // cdab
  __m128i state1 = _mm_shuffle_epi32(_mm_loadu_si128(reinterpret_cast<const __m128i*>(state + 4)), 0xB1); // ghef
  __m128i state0 = _mm_alignr_epi8(tmp, state1, 8); // abef
  state1 = _mm_blend_epi16(state1, tmp, 0xF0);      // cdgh

  const __m128i abef_save = state0;
  const __m128i cdgh_save = state1;

  __m128i msg0 = _mm_loadu_si128(reinterpret_cast<const __m128i*>(w_in + 0));
  __m128i msg1 = _mm_loadu_si128(reinterpret_cast<const __m128i*>(w_in + 4));
  __m128i msg2 = _mm_loadu_si128(reinterpret_cast<const __m128i*>(w_in + 8));
  __m128i msg3 = _mm_loadu_si128(reinterpret_cast<const __m128i*>(w_in + 12));

  auto rnds4 = [&](__m128i m, int k_off) {
    __m128i k = _mm_loadu_si128(reinterpret_cast<const __m128i*>(SHA256_K + k_off));
    __m128i msg = _mm_add_epi32(m, k);
    state1 = _mm_sha256rnds2_epu32(state1, state0, msg);
    msg = _mm_shuffle_epi32(msg, 0x0E);
    state0 = _mm_sha256rnds2_epu32(state0, state1, msg);
  };

  // Rounds 0..3
  rnds4(msg0, 0);
  // Rounds 4..7
  rnds4(msg1, 4);
  msg0 = _mm_sha256msg1_epu32(msg0, msg1);
  // Rounds 8..11
  rnds4(msg2, 8);
  msg1 = _mm_sha256msg1_epu32(msg1, msg2);
  // Rounds 12..15
  rnds4(msg3, 12);
  msg0 = _mm_add_epi32(msg0, _mm_alignr_epi8(msg3, msg2, 4));
  msg0 = _mm_sha256msg2_epu32(msg0, msg3);
  msg2 = _mm_sha256msg1_epu32(msg2, msg3);

  for (int r = 16; r < 48; r += 16) {
    rnds4(msg0, r + 0);
    msg1 = _mm_add_epi32(msg1, _mm_alignr_epi8(msg0, msg3, 4));
    msg1 = _mm_sha256msg2_epu32(msg1, msg0);
    msg3 = _mm_sha256msg1_epu32(msg3, msg0);

    rnds4(msg1, r + 4);
    msg2 = _mm_add_epi32(msg2, _mm_alignr_epi8(msg1, msg0, 4));
    msg2 = _mm_sha256msg2_epu32(msg2, msg1);
    msg0 = _mm_sha256msg1_epu32(msg0, msg1);

    rnds4(msg2, r + 8);
    msg3 = _mm_add_epi32(msg3, _mm_alignr_epi8(msg2, msg1, 4));
    msg3 = _mm_sha256msg2_epu32(msg3, msg2);
    msg1 = _mm_sha256msg1_epu32(msg1, msg2);

    rnds4(msg3, r + 12);
    msg0 = _mm_add_epi32(msg0, _mm_alignr_epi8(msg3, msg2, 4));
    msg0 = _mm_sha256msg2_epu32(msg0, msg3);
    msg2 = _mm_sha256msg1_epu32(msg2, msg3);
  }

  rnds4(msg0, 48);
  rnds4(msg1, 52);
  rnds4(msg2, 56);
  rnds4(msg3, 60);

  state0 = _mm_add_epi32(state0, abef_save);
  state1 = _mm_add_epi32(state1, cdgh_save);

  // Unpack {a, b, e, f} + {c, d, g, h} back into {a,b,c,d}, {e,f,g,h}
  tmp = _mm_shuffle_epi32(state0, 0x1B);   // feba
  state1 = _mm_shuffle_epi32(state1, 0xB1); // dchg
  state0 = _mm_blend_epi16(tmp, state1, 0xF0); // dcba
  state1 = _mm_alignr_epi8(state1, tmp, 8);    // hgfe
  state0 = _mm_shuffle_epi32(state0, 0x1B);    // abcd
  state1 = _mm_shuffle_epi32(state1, 0xB1);    // Wait: hgfe -> efgh
  _mm_storeu_si128(reinterpret_cast<__m128i*>(state), state0);
  _mm_storeu_si128(reinterpret_cast<__m128i*>(state + 4), state1);
}
static constexpr const char* HASH_BACKEND_NAME = "sha-ni";
#else
static inline void sha256_transform_words(uint32_t state[8], const uint32_t w_in[16]) {
  sha256_transform_scalar(state, w_in);
}
static constexpr const char* HASH_BACKEND_NAME = "scalar";
#endif

static inline void sha256_transform_bytes(uint32_t state[8], const uint8_t block[64]) {
  uint32_t w[16];
  for (int i = 0; i < 16; ++i) w[i] = read_be32(block + i * 4);
  sha256_transform_words(state, w);
}

static void sha256_bytes(const uint8_t* data, size_t len, uint8_t out[32]) {
  uint32_t state[8];
  std::memcpy(state, SHA256_IV, sizeof(state));

  size_t off = 0;
  while (len - off >= 64) {
    sha256_transform_bytes(state, data + off);
    off += 64;
  }

  uint8_t tail[128];
  std::memset(tail, 0, sizeof(tail));
  size_t rem = len - off;
  if (rem > 0) std::memcpy(tail, data + off, rem);
  tail[rem] = 0x80;
  size_t total_blocks_bytes = (rem + 1 + 8 <= 64) ? 64 : 128;
  uint64_t bit_len = uint64_t(len) * 8ULL;
  for (int i = 0; i < 8; ++i) {
    tail[total_blocks_bytes - 1 - i] = uint8_t((bit_len >> (i * 8)) & 0xffu);
  }
  sha256_transform_bytes(state, tail);
  if (total_blocks_bytes == 128) sha256_transform_bytes(state, tail + 64);

  for (int i = 0; i < 8; ++i) write_be32(out + i * 4, state[i]);
}

static void sha256d_bytes(const uint8_t* data, size_t len, uint8_t out[32]) {
  uint8_t first[32];
  sha256_bytes(data, len, first);
  sha256_bytes(first, 32, out);
}

// Precompute midstate for bytes [0..63] and prepare invariant words [16, 17, 18] of block 2
struct MidstateWork {
  uint32_t midstate[8];
  uint32_t tail_words[16]; // W[0..2] = bytes 64..75 BE, W[3] = nonce placeholder, W[4..15] = padding + len 640
};

static inline void prepare_midstate(const uint8_t header80[80], MidstateWork& work) {
  std::memcpy(work.midstate, SHA256_IV, sizeof(work.midstate));
  sha256_transform_bytes(work.midstate, header80);

  std::memset(work.tail_words, 0, sizeof(work.tail_words));
  work.tail_words[0] = read_be32(header80 + 64);
  work.tail_words[1] = read_be32(header80 + 68);
  work.tail_words[2] = read_be32(header80 + 72);
  work.tail_words[3] = 0;
  work.tail_words[4] = 0x80000000u;
  work.tail_words[15] = 640u; // 80 * 8 bits
}

static inline void hash_with_midstate(const MidstateWork& work, uint32_t nonce, uint32_t out_state[8]) {
  uint32_t b2[16];
  std::memcpy(b2, work.tail_words, sizeof(b2));
  b2[3] = bswap32(nonce); // serializeHeader writes nonce as little-endian uint32 -> BE word is bswap32(nonce)

  uint32_t s1[8];
  std::memcpy(s1, work.midstate, sizeof(s1));
  sha256_transform_words(s1, b2);

  uint32_t b3[16] = {
    s1[0], s1[1], s1[2], s1[3], s1[4], s1[5], s1[6], s1[7],
    0x80000000u, 0, 0, 0, 0, 0, 0, 256u
  };
  std::memcpy(out_state, SHA256_IV, sizeof(SHA256_IV));
  sha256_transform_words(out_state, b3);
}

// Convert out_state (internal order words) into big-endian display order uint32[8] (word 0 = MSW)
static inline void state_to_display_be(const uint32_t out_state[8], uint32_t be[8]) {
  for (int i = 0; i < 8; ++i) be[i] = bswap32(out_state[7 - i]);
}

static inline int leading_zero_bits_be(const uint32_t be[8]) {
  int zeros = 0;
  for (int i = 0; i < 8; ++i) {
    uint32_t w = be[i];
    if (w == 0) {
      zeros += 32;
      continue;
    }
#if defined(__GNUC__) || defined(__clang__)
    zeros += __builtin_clz(w);
#else
    while ((w & 0x80000000u) == 0) { ++zeros; w <<= 1; }
#endif
    break;
  }
  return zeros;
}

static inline bool be_le(const uint32_t a[8], const uint32_t b[8]) {
  for (int i = 0; i < 8; ++i) {
    if (a[i] < b[i]) return true;
    if (a[i] > b[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------- Target / Hex Helpers

static bool hex_to_bytes(const std::string& hex, std::vector<uint8_t>& out) {
  if (hex.size() % 2 != 0) return false;
  out.resize(hex.size() / 2);
  auto val = [](char c) -> int {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
  };
  for (size_t i = 0; i < out.size(); ++i) {
    int hi = val(hex[i * 2]);
    int lo = val(hex[i * 2 + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = uint8_t((hi << 4) | lo);
  }
  return true;
}

static std::string bytes_to_hex(const uint8_t* data, size_t len) {
  static const char HEX[] = "0123456789abcdef";
  std::string out(len * 2, '0');
  for (size_t i = 0; i < len; ++i) {
    out[i * 2] = HEX[(data[i] >> 4) & 0xf];
    out[i * 2 + 1] = HEX[data[i] & 0xf];
  }
  return out;
}

static std::string u32_to_hex8(uint32_t v) {
  char buf[9];
  std::snprintf(buf, sizeof(buf), "%08x", v);
  return std::string(buf);
}

using Target256 = std::array<uint32_t, 8>; // big-endian words: [0] is MSW

static Target256 bits_to_target(uint32_t bits) {
  Target256 t{};
  uint32_t exp = bits >> 24;
  uint32_t mant = bits & 0x007fffffu;
  if (bits & 0x00800000u) return t;
  uint8_t bytes[32]{};
  if (exp <= 3) {
    uint32_t shifted = mant >> (8 * (3 - exp));
    bytes[29] = uint8_t((shifted >> 16) & 0xffu);
    bytes[30] = uint8_t((shifted >> 8) & 0xffu);
    bytes[31] = uint8_t(shifted & 0xffu);
  } else if (exp <= 32) {
    size_t pos = 32 - exp;
    bytes[pos] = uint8_t((mant >> 16) & 0xffu);
    if (pos + 1 < 32) bytes[pos + 1] = uint8_t((mant >> 8) & 0xffu);
    if (pos + 2 < 32) bytes[pos + 2] = uint8_t(mant & 0xffu);
  }
  for (int i = 0; i < 8; ++i) t[i] = read_be32(bytes + i * 4);
  return t;
}

// Compute share target matching src/stratum.js diffToTarget(diff)
static Target256 diff_to_target(double diff) {
  if (!(diff > 0.0) || !std::isfinite(diff)) diff = 1.0;

  // 256-bit integer math in 32-bit limbs (MSW first)
  auto mul_u32 = [](const std::array<uint32_t, 9>& a, uint64_t m) {
    std::array<uint32_t, 9> r{};
    uint64_t carry = 0;
    for (int i = 8; i >= 0; --i) {
      uint64_t prod = uint64_t(a[i]) * m + carry;
      r[i] = uint32_t(prod & 0xffffffffu);
      carry = prod >> 32;
    }
    return r;
  };
  auto div_u64 = [](const std::array<uint32_t, 9>& a, uint64_t d) {
    std::array<uint32_t, 9> q{};
    uint64_t rem = 0;
    for (int i = 0; i < 9; ++i) {
#if defined(__SIZEOF_INT128__)
      __uint128_t wide = (static_cast<__uint128_t>(rem) << 32) | a[i];
      q[i] = static_cast<uint32_t>(wide / d);
      rem = static_cast<uint64_t>(wide % d);
#else
      uint64_t cur = (rem << 32) | a[i];
      q[i] = uint32_t(cur / d);
      rem = cur % d;
#endif
    }
    return q;
  };

  std::array<uint32_t, 9> base{};
  base[2] = 0xffff0000u; // DIFF1_TARGET shifted into index 1..8 (MSW = base[1]=0, base[2]=0xffff0000)

  std::array<uint32_t, 9> res{};
  if (diff < 1.0) {
    uint64_t invScaled = std::max<uint64_t>(1ULL, static_cast<uint64_t>(std::llround((1.0 / diff) * 1024.0)));
    if (invScaled > (1ULL << 40)) invScaled = (1ULL << 40);
    auto num = mul_u32(base, invScaled);
    res = div_u64(num, 1024ULL);
  } else {
    constexpr uint64_t SCALE = 65536ULL;
    double scaled_d = std::round(diff * double(SCALE));
    uint64_t scaled = (scaled_d >= 1.0 && scaled_d < 1e18) ? static_cast<uint64_t>(scaled_d) : 1ULL;
    auto num = mul_u32(base, SCALE);
    res = div_u64(num, scaled);
  }

  Target256 t{};
  if (res[0] > 0) {
    t.fill(0xffffffffu);
    return t;
  }
  for (int i = 0; i < 8; ++i) t[i] = res[i + 1];
  bool all_zero = true;
  for (uint32_t w : t) if (w != 0) all_zero = false;
  if (all_zero) t[7] = 1;
  return t;
}

// ---------------------------------------------------------------- OS Core Pinning & Sockets

static void pin_worker_thread(size_t worker_idx, bool enable_pin) {
  if (!enable_pin) return;
  unsigned int hw = std::thread::hardware_concurrency();
  if (hw == 0) hw = 1;
  unsigned int core = static_cast<unsigned int>(worker_idx % hw);

#if defined(__APPLE__)
  // Hint scheduler to run mining threads on Performance cores (P-cores on Apple Silicon)
  pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
  thread_affinity_policy_data_t policy = { static_cast<integer_t>(worker_idx + 1) };
  thread_policy_set(mach_thread_self(), THREAD_AFFINITY_POLICY,
                    reinterpret_cast<thread_policy_t>(&policy), THREAD_AFFINITY_POLICY_COUNT);
  (void)core;
#elif defined(__linux__)
  cpu_set_t cpuset;
  CPU_ZERO(&cpuset);
  CPU_SET(core, &cpuset);
  pthread_setaffinity_np(pthread_self(), sizeof(cpu_set_t), &cpuset);
#elif defined(_WIN32)
  if (core < 64) SetThreadAffinityMask(GetCurrentThread(), 1ULL << core);
#endif
}

static void close_socket(sock_t s) {
  if (s == INVALID_SOCK) return;
#if defined(_WIN32)
  closesocket(s);
#else
  ::close(s);
#endif
}

static sock_t tcp_connect(const std::string& host, int port) {
  struct addrinfo hints{};
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo* res = nullptr;
  std::string port_str = std::to_string(port);
  if (getaddrinfo(host.c_str(), port_str.c_str(), &hints, &res) != 0 || !res) return INVALID_SOCK;

  sock_t s = INVALID_SOCK;
  for (auto* p = res; p != nullptr; p = p->ai_next) {
    s = socket(p->ai_family, p->ai_socktype, p->ai_protocol);
    if (s == INVALID_SOCK) continue;
    int nodelay = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&nodelay), sizeof(nodelay));
    if (connect(s, p->ai_addr, static_cast<int>(p->ai_addrlen)) == 0) break;
    close_socket(s);
    s = INVALID_SOCK;
  }
  freeaddrinfo(res);
  return s;
}

static bool send_all(sock_t s, const std::string& line) {
  size_t sent = 0;
  while (sent < line.size()) {
#if defined(_WIN32)
    int n = send(s, line.data() + sent, int(line.size() - sent), 0);
#else
    ssize_t n = ::send(s, line.data() + sent, line.size() - sent, 0);
#endif
    if (n <= 0) return false;
    sent += size_t(n);
  }
  return true;
}

// ---------------------------------------------------------------- Tiny Stratum JSON Parser

namespace minijson {

struct Value {
  enum Type { JNull, JBool, JNum, JStr, JArr, JObj } type = JNull;
  bool b = false;
  double num = 0.0;
  std::string str;
  std::vector<Value> arr;
  std::vector<std::pair<std::string, Value>> obj;

  const Value* get(const std::string& k) const {
    if (type != JObj) return nullptr;
    for (const auto& kv : obj) if (kv.first == k) return &kv.second;
    return nullptr;
  }
};

struct Parser {
  const std::string& s;
  size_t i = 0;

  void skip_ws() {
    while (i < s.size() && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) ++i;
  }

  bool parse_string(std::string& out) {
    if (i >= s.size() || s[i] != '"') return false;
    ++i;
    out.clear();
    while (i < s.size()) {
      char c = s[i++];
      if (c == '"') return true;
      if (c == '\\') {
        if (i >= s.size()) return false;
        char e = s[i++];
        switch (e) {
          case '"': case '\\': case '/': out.push_back(e); break;
          case 'b': out.push_back('\b'); break;
          case 'f': out.push_back('\f'); break;
          case 'n': out.push_back('\n'); break;
          case 'r': out.push_back('\r'); break;
          case 't': out.push_back('\t'); break;
          case 'u':
            if (i + 4 > s.size()) return false;
            i += 4;
            out.push_back('?');
            break;
          default: out.push_back(e); break;
        }
      } else {
        out.push_back(c);
      }
    }
    return false;
  }

  bool parse_value(Value& v, int depth = 0) {
    if (depth > 32) return false;
    skip_ws();
    if (i >= s.size()) return false;
    char c = s[i];
    if (c == 'n' && s.compare(i, 4, "null") == 0) { i += 4; v = Value{}; return true; }
    if (c == 't' && s.compare(i, 4, "true") == 0) { i += 4; v.type = Value::JBool; v.b = true; return true; }
    if (c == 'f' && s.compare(i, 5, "false") == 0) { i += 5; v.type = Value::JBool; v.b = false; return true; }
    if (c == '"') { v.type = Value::JStr; return parse_string(v.str); }
    if (c == '[') {
      v.type = Value::JArr;
      ++i;
      skip_ws();
      if (i < s.size() && s[i] == ']') { ++i; return true; }
      while (i < s.size()) {
        Value elem;
        if (!parse_value(elem, depth + 1)) return false;
        v.arr.push_back(std::move(elem));
        skip_ws();
        if (i < s.size() && s[i] == ',') { ++i; continue; }
        if (i < s.size() && s[i] == ']') { ++i; return true; }
        return false;
      }
      return false;
    }
    if (c == '{') {
      v.type = Value::JObj;
      ++i;
      skip_ws();
      if (i < s.size() && s[i] == '}') { ++i; return true; }
      while (i < s.size()) {
        skip_ws();
        std::string key;
        if (!parse_string(key)) return false;
        skip_ws();
        if (i >= s.size() || s[i] != ':') return false;
        ++i;
        Value val;
        if (!parse_value(val, depth + 1)) return false;
        v.obj.emplace_back(std::move(key), std::move(val));
        skip_ws();
        if (i < s.size() && s[i] == ',') { ++i; continue; }
        if (i < s.size() && s[i] == '}') { ++i; return true; }
        return false;
      }
      return false;
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
      size_t start = i;
      if (s[i] == '-') ++i;
      while (i < s.size() && ((s[i] >= '0' && s[i] <= '9') || s[i] == '.' || s[i] == 'e' || s[i] == 'E' || s[i] == '+' || s[i] == '-')) {
        ++i;
      }
      v.type = Value::JNum;
      v.num = std::strtod(s.substr(start, i - start).c_str(), nullptr);
      return true;
    }
    return false;
  }
};

static bool parse(const std::string& line, Value& out) {
  Parser p{ line, 0 };
  return p.parse_value(out);
}

static std::string escape(const std::string& in) {
  std::string out;
  out.reserve(in.size() + 8);
  for (char c : in) {
    if (c == '"' || c == '\\') { out.push_back('\\'); out.push_back(c); }
    else out.push_back(c);
  }
  return out;
}

} // namespace minijson

// ---------------------------------------------------------------- Mining Job & Stratum State

struct StratumJob {
  uint64_t generation = 0;
  std::string job_id;
  std::array<uint8_t, 32> prevhash_internal{};
  std::vector<uint8_t> coinb1;
  std::vector<uint8_t> coinb2;
  std::vector<std::array<uint8_t, 32>> merkle_branch;
  uint32_t version = 0;
  uint32_t nbits = 0;
  uint32_t ntime = 0;
  std::string ntime_hex;
  std::vector<uint8_t> extranonce1;
  size_t extranonce2_size = 4;
  double difficulty = 1.0;
  Target256 share_target{};
  Target256 block_target{};
};

static bool build_header_for_extranonce2(const StratumJob& job, const std::vector<uint8_t>& en2, uint8_t header80[80]) {
  std::vector<uint8_t> cb;
  cb.reserve(job.coinb1.size() + job.extranonce1.size() + en2.size() + job.coinb2.size());
  cb.insert(cb.end(), job.coinb1.begin(), job.coinb1.end());
  cb.insert(cb.end(), job.extranonce1.begin(), job.extranonce1.end());
  cb.insert(cb.end(), en2.begin(), en2.end());
  cb.insert(cb.end(), job.coinb2.begin(), job.coinb2.end());

  uint8_t root[32];
  sha256d_bytes(cb.data(), cb.size(), root);
  for (const auto& sib : job.merkle_branch) {
    uint8_t pair[64];
    std::memcpy(pair, root, 32);
    std::memcpy(pair + 32, sib.data(), 32);
    sha256d_bytes(pair, 64, root);
  }

  write_le32(header80 + 0, job.version);
  std::memcpy(header80 + 4, job.prevhash_internal.data(), 32);
  std::memcpy(header80 + 36, root, 32);
  write_le32(header80 + 68, job.ntime);
  write_le32(header80 + 72, job.nbits);
  write_le32(header80 + 76, 0);
  return true;
}

static std::atomic<bool> g_stop{ false };

static void on_sigint(int) {
  g_stop.store(true, std::memory_order_relaxed);
}

// ---------------------------------------------------------------- Self-Test & Benchmark

static int run_selftest() {
  std::cout << "[selftest] Backend: " << HASH_BACKEND_NAME << "\n";

  // 1. Bitcoin Genesis Block (Block #0)
  // Version=1, Prev=00..00, Merkle=4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b,
  // Time=1231006505 (0x495fab29), Bits=0x1d00ffff, Nonce=2083236893 (0x7c2bac1d)
  // Expected display hash: 000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f
  std::vector<uint8_t> genesis_merkle;
  hex_to_bytes("4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b", genesis_merkle);
  std::reverse(genesis_merkle.begin(), genesis_merkle.end());

  uint8_t gen_hdr[80]{};
  write_le32(gen_hdr + 0, 1u);
  std::memcpy(gen_hdr + 36, genesis_merkle.data(), 32);
  write_le32(gen_hdr + 68, 1231006505u);
  write_le32(gen_hdr + 72, 0x1d00ffffu);
  write_le32(gen_hdr + 76, 2083236893u);

  uint8_t full_hash[32];
  sha256d_bytes(gen_hdr, 80, full_hash);
  std::reverse(full_hash, full_hash + 32);
  std::string gen_hex = bytes_to_hex(full_hash, 32);

  MidstateWork gen_mid{};
  prepare_midstate(gen_hdr, gen_mid);
  uint32_t out_s[8];
  hash_with_midstate(gen_mid, 2083236893u, out_s);
  uint32_t gen_be[8];
  state_to_display_be(out_s, gen_be);
  uint8_t mid_bytes[32];
  for (int i = 0; i < 8; ++i) write_be32(mid_bytes + i * 4, gen_be[i]);
  std::string gen_mid_hex = bytes_to_hex(mid_bytes, 32);

  const std::string expected_gen = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
  if (gen_hex != expected_gen || gen_mid_hex != expected_gen) {
    std::cerr << "[selftest] FAIL genesis: full=" << gen_hex << " mid=" << gen_mid_hex << "\n";
    return 1;
  }
  Target256 gen_target = bits_to_target(0x1d00ffffu);
  if (!be_le(gen_be, gen_target.data())) {
    std::cerr << "[selftest] FAIL genesis target check\n";
    return 1;
  }
  std::cout << "[selftest] PASS Genesis block hash: " << gen_mid_hex << "\n";

  // 2. Bitcoin Block #100,000 + Stratum prevhash word-reversal verification
  const std::string b100k_prev_disp = "000000000002d01c1fccc21636b607dfd930d31d01c3a62104612a1719011250";
  // Simulate Stratum prevHashForStratum: reverse 8-char chunks of display prevHash
  std::string stratum_prev;
  for (int i = 56; i >= 0; i -= 8) stratum_prev += b100k_prev_disp.substr(i, 8);
  std::vector<uint8_t> sp_bytes;
  hex_to_bytes(stratum_prev, sp_bytes);
  std::array<uint8_t, 32> b100k_prev_internal{};
  for (size_t i = 0; i < 8; ++i) {
    uint32_t w = read_be32(sp_bytes.data() + i * 4);
    write_le32(b100k_prev_internal.data() + i * 4, w);
  }

  std::vector<uint8_t> b100k_merkle;
  hex_to_bytes("f3e94742aca4b5ef85488dc37c06c3282295ffec960994b2c0d5ac2a25a95766", b100k_merkle);
  std::reverse(b100k_merkle.begin(), b100k_merkle.end());

  uint8_t hdr100[80]{};
  write_le32(hdr100 + 0, 1u);
  std::memcpy(hdr100 + 4, b100k_prev_internal.data(), 32);
  std::memcpy(hdr100 + 36, b100k_merkle.data(), 32);
  write_le32(hdr100 + 68, 1293623863u);
  write_le32(hdr100 + 72, 0x1b04864cu);
  write_le32(hdr100 + 76, 274148111u);

  MidstateWork m100{};
  prepare_midstate(hdr100, m100);
  hash_with_midstate(m100, 274148111u, out_s);
  uint32_t be100[8];
  state_to_display_be(out_s, be100);
  uint8_t out100[32];
  for (int i = 0; i < 8; ++i) write_be32(out100 + i * 4, be100[i]);
  std::string hex100 = bytes_to_hex(out100, 32);

  const std::string expected_100k = "000000000003ba27aa200b1cecaad478d2b00432346c3f1f3986da1afd33e506";
  if (hex100 != expected_100k) {
    std::cerr << "[selftest] FAIL block 100000: got=" << hex100 << " exp=" << expected_100k << "\n";
    return 1;
  }
  std::cout << "[selftest] PASS Block #100,000 (midstate + Stratum prevhash): " << hex100 << "\n";
  return 0;
}

static int run_bench(int seconds, unsigned int threads, bool pin_cores) {
  std::cout << "[bench] Running " << seconds << "s benchmark · backend=" << HASH_BACKEND_NAME
            << " · threads=" << threads << " · pin=" << (pin_cores ? "on" : "off") << "\n";

  uint8_t dummy[80]{};
  write_le32(dummy + 0, 0x20000000u);
  write_le32(dummy + 72, 0x1d00ffffu);
  MidstateWork base_work{};
  prepare_midstate(dummy, base_work);

  std::atomic<uint64_t> total_hashes{ 0 };
  std::atomic<int> best_zeros{ 0 };
  std::atomic<bool> done{ false };

  auto t0 = std::chrono::steady_clock::now();
  std::vector<std::thread> workers;
  for (unsigned int ti = 0; ti < threads; ++ti) {
    workers.emplace_back([&, ti]() {
      pin_worker_thread(ti, pin_cores);
      MidstateWork work = base_work;
      work.tail_words[0] ^= static_cast<uint32_t>(ti * 0x9e3779b9u);
      uint32_t nonce = ti * 0x1000000u;
      int local_best = 0;
      uint32_t out_s[8];
      uint32_t be[8];
      while (!done.load(std::memory_order_relaxed) && !g_stop.load(std::memory_order_relaxed)) {
        for (int k = 0; k < 65536; ++k) {
          hash_with_midstate(work, nonce++, out_s);
          if ((bswap32(out_s[7]) & 0xfff00000u) == 0u) {
            state_to_display_be(out_s, be);
            int z = leading_zero_bits_be(be);
            if (z > local_best) local_best = z;
          }
        }
        total_hashes.fetch_add(65536ULL, std::memory_order_relaxed);
      }
      int cur = best_zeros.load(std::memory_order_relaxed);
      while (local_best > cur && !best_zeros.compare_exchange_weak(cur, local_best)) {}
    });
  }

  for (int i = 0; i < seconds * 10 && !g_stop.load(std::memory_order_relaxed); ++i) {
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }
  done.store(true, std::memory_order_relaxed);
  for (auto& w : workers) w.join();

  double elapsed = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
  uint64_t h = total_hashes.load();
  double mhs = (double(h) / std::max(0.001, elapsed)) / 1e6;
  std::cout << std::fixed << std::setprecision(2)
            << "[bench] " << h << " hashes in " << elapsed << "s -> "
            << mhs << " MH/s (" << (mhs / threads) << " MH/s per thread · best="
            << best_zeros.load() << "b)\n";
  return 0;
}

// ---------------------------------------------------------------- Stratum Client Runner

struct Config {
  std::string host = "127.0.0.1";
  int port = 3333;
  std::string address;
  std::string worker = "cpp1";
  unsigned int threads = 0;
  double suggest_diff = 0.1;
  bool pin_cores = true;
  bool selftest = false;
  int bench_seconds = 0;
};

static void print_usage(const char* prog) {
  std::cout << "LuckyNonce Native Stratum v1 CPU Miner (" << HASH_BACKEND_NAME << ")\n"
            << "Usage: " << prog << " --address <btc-address> [options]\n\n"
            << "Options:\n"
            << "  --address <addr>   Bitcoin payout address (required for mining)\n"
            << "  --host <host>      Stratum host (default: 127.0.0.1)\n"
            << "  --port <port>      Stratum port (default: 3333)\n"
            << "  --worker <name>    Worker suffix sent as <address>.<name> (default: cpp1)\n"
            << "  --threads <n>      Worker threads (default: all CPU cores)\n"
            << "  --diff <d>         Suggested initial share difficulty (default: 0.1)\n"
            << "  --no-pin           Disable OS core pinning / macOS Performance-core QoS\n"
            << "  --selftest         Verify SHA-256d + midstate against Genesis & Block #100,000\n"
            << "  --bench [sec]      Run standalone multi-core MH/s benchmark (default: 5s)\n"
            << "  --help             Show this help\n";
}

} // namespace luckynonce

int main(int argc, char** argv) {
  using namespace luckynonce;

  Config cfg;
  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    auto need = [&](const char* flag) -> std::string {
      if (i + 1 >= argc) {
        std::cerr << "Missing value for " << flag << "\n";
        std::exit(2);
      }
      return argv[++i];
    };
    if (a == "--help" || a == "-h") { print_usage(argv[0]); return 0; }
    else if (a == "--selftest") cfg.selftest = true;
    else if (a == "--bench") {
      if (i + 1 < argc && argv[i + 1][0] != '-') cfg.bench_seconds = std::max(1, std::atoi(argv[++i]));
      else cfg.bench_seconds = 5;
    }
    else if (a == "--host" || a == "-o") cfg.host = need("--host");
    else if (a == "--port" || a == "-p") cfg.port = std::atoi(need("--port").c_str());
    else if (a == "--address" || a == "-u") cfg.address = need("--address");
    else if (a == "--worker" || a == "-w") cfg.worker = need("--worker");
    else if (a == "--threads" || a == "-t") cfg.threads = static_cast<unsigned int>(std::max(1, std::atoi(need("--threads").c_str())));
    else if (a == "--diff" || a == "-d") cfg.suggest_diff = std::strtod(need("--diff").c_str(), nullptr);
    else if (a == "--no-pin") cfg.pin_cores = false;
    else {
      std::cerr << "Unknown option: " << a << "\n";
      print_usage(argv[0]);
      return 2;
    }
  }

  unsigned int hw = std::thread::hardware_concurrency();
  if (hw == 0) hw = 1;
  if (cfg.threads == 0) cfg.threads = hw;

#if !defined(_WIN32)
  std::signal(SIGINT, on_sigint);
  std::signal(SIGTERM, on_sigint);
  std::signal(SIGPIPE, SIG_IGN);
#else
  WSADATA wsa{};
  WSAStartup(MAKEWORD(2, 2), &wsa);
#endif

  if (cfg.selftest) return run_selftest();
  if (cfg.bench_seconds > 0) return run_bench(cfg.bench_seconds, cfg.threads, cfg.pin_cores);

  if (cfg.address.empty()) {
    std::cerr << "Error: --address <bitcoin-payout-address> is required.\n";
    print_usage(argv[0]);
    return 2;
  }

  const std::string worker_user = cfg.worker.empty() ? cfg.address : (cfg.address + "." + cfg.worker);

  std::mutex job_mu;
  StratumJob current_job;
  std::atomic<uint64_t> job_gen{ 0 };
  std::atomic<uint32_t> en2_counter{ 0 };
  std::atomic<uint64_t> total_hashes{ 0 };
  std::atomic<uint64_t> accepted_shares{ 0 };
  std::atomic<uint64_t> rejected_shares{ 0 };
  std::atomic<uint64_t> blocks_found{ 0 };
  std::atomic<int> best_zeros{ 0 };

  std::mutex sock_mu;
  sock_t active_sock = INVALID_SOCK;
  std::atomic<uint64_t> req_seq{ 10 };

  auto submit_share = [&](const StratumJob& job, const std::vector<uint8_t>& en2, uint32_t nonce, bool is_block) {
    std::string en2_hex = bytes_to_hex(en2.data(), en2.size());
    std::string nonce_hex = u32_to_hex8(nonce);
    uint64_t id = req_seq.fetch_add(1, std::memory_order_relaxed);
    std::ostringstream oss;
    oss << "{\"id\":" << id << ",\"method\":\"mining.submit\",\"params\":[\""
        << minijson::escape(worker_user) << "\",\""
        << minijson::escape(job.job_id) << "\",\""
        << en2_hex << "\",\""
        << minijson::escape(job.ntime_hex) << "\",\""
        << nonce_hex << "\"]}\n";
    std::lock_guard<std::mutex> lk(sock_mu);
    if (active_sock != INVALID_SOCK) send_all(active_sock, oss.str());
    if (is_block) {
      std::cout << "[BLOCK CANDIDATE] job=" << job.job_id << " en2=" << en2_hex
                << " nonce=" << nonce_hex << " submitted to " << cfg.host << ":" << cfg.port << "!\n" << std::flush;
    }
  };

  std::cout << "[luckynonce-miner] Connecting to stratum+tcp://" << cfg.host << ":" << cfg.port
            << " | user=" << worker_user
            << " | backend=" << HASH_BACKEND_NAME
            << " | threads=" << cfg.threads
            << " | pin=" << (cfg.pin_cores ? "on" : "off") << "\n" << std::flush;

  // Launch mining worker pool (spins lightly until job_gen > 0)
  std::vector<std::thread> workers;
  workers.reserve(cfg.threads);
  for (unsigned int ti = 0; ti < cfg.threads; ++ti) {
    workers.emplace_back([&, ti]() {
      pin_worker_thread(ti, cfg.pin_cores);
      uint64_t seen_gen = 0;
      StratumJob job{};
      uint32_t out_s[8];
      uint32_t be[8];

      while (!g_stop.load(std::memory_order_relaxed)) {
        uint64_t gen = job_gen.load(std::memory_order_acquire);
        if (gen == 0) {
          std::this_thread::sleep_for(std::chrono::milliseconds(50));
          continue;
        }
        if (gen != seen_gen) {
          std::lock_guard<std::mutex> lk(job_mu);
          job = current_job;
          seen_gen = job.generation;
          if (seen_gen == 0) continue;
        }

        uint32_t en2_val = en2_counter.fetch_add(1, std::memory_order_relaxed);
        std::vector<uint8_t> en2(job.extranonce2_size, 0);
        for (size_t b = 0; b < std::min<size_t>(4, en2.size()); ++b) {
          en2[en2.size() - 1 - b] = uint8_t((en2_val >> (b * 8)) & 0xffu);
        }

        uint8_t hdr[80]{};
        build_header_for_extranonce2(job, en2, hdr);
        MidstateWork work{};
        prepare_midstate(hdr, work);

        const uint32_t share_msw = job.share_target[0];
        uint32_t nonce = 0;
        bool job_changed = false;

        // Walk 2^32 nonces in 65536-nonce batches so template switches interrupt within ~1ms
        for (uint32_t batch = 0; batch < 65536u; ++batch) {
          if (g_stop.load(std::memory_order_relaxed) || job_gen.load(std::memory_order_relaxed) != seen_gen) {
            job_changed = true;
            break;
          }
          for (uint32_t i = 0; i < 65536u; ++i, ++nonce) {
            hash_with_midstate(work, nonce, out_s);
            uint32_t msw = bswap32(out_s[7]);
            if (msw <= share_msw) {
              state_to_display_be(out_s, be);
              int z = leading_zero_bits_be(be);
              int prev_z = best_zeros.load(std::memory_order_relaxed);
              while (z > prev_z && !best_zeros.compare_exchange_weak(prev_z, z)) {}

              if (be_le(be, job.share_target.data())) {
                bool is_block = be_le(be, job.block_target.data());
                if (is_block) blocks_found.fetch_add(1, std::memory_order_relaxed);
                submit_share(job, en2, nonce, is_block);
              }
            }
          }
          total_hashes.fetch_add(65536ULL, std::memory_order_relaxed);
        }
        (void)job_changed;
      }
    });
  }

  // Live stats reporter thread (every 2s)
  std::thread stats_thread([&]() {
    auto last_at = std::chrono::steady_clock::now();
    uint64_t last_h = 0;
    while (!g_stop.load(std::memory_order_relaxed)) {
      std::this_thread::sleep_for(std::chrono::seconds(2));
      if (g_stop.load(std::memory_order_relaxed)) break;
      auto now = std::chrono::steady_clock::now();
      double dt = std::chrono::duration<double>(now - last_at).count();
      uint64_t h = total_hashes.load(std::memory_order_relaxed);
      double mhs = (double(h - last_h) / std::max(0.1, dt)) / 1e6;
      last_at = now;
      last_h = h;
      if (job_gen.load(std::memory_order_relaxed) == 0) continue;
      double d = 1.0;
      std::string jid;
      {
        std::lock_guard<std::mutex> lk(job_mu);
        d = current_job.difficulty;
        jid = current_job.job_id;
      }
      std::cout << std::fixed << std::setprecision(2)
                << "[stats] " << mhs << " MH/s"
                << " | shares ok=" << accepted_shares.load()
                << " rej=" << rejected_shares.load()
                << " blocks=" << blocks_found.load()
                << " | best=" << best_zeros.load() << "b"
                << " | diff=" << std::setprecision(d < 1.0 ? 6 : 2) << d
                << " | job=" << jid << "\n" << std::flush;
    }
  });

  // TCP Stratum connection & reconnect loop
  int backoff_sec = 2;
  while (!g_stop.load(std::memory_order_relaxed)) {
    sock_t s = tcp_connect(cfg.host, cfg.port);
    if (s == INVALID_SOCK) {
      std::cerr << "[stratum] Could not connect to " << cfg.host << ":" << cfg.port
                << " — retrying in " << backoff_sec << "s\n";
      for (int i = 0; i < backoff_sec * 5 && !g_stop.load(std::memory_order_relaxed); ++i) {
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
      }
      backoff_sec = std::min(30, backoff_sec * 2);
      continue;
    }
    backoff_sec = 2;
    {
      std::lock_guard<std::mutex> lk(sock_mu);
      active_sock = s;
    }
    std::cout << "[stratum] Connected to " << cfg.host << ":" << cfg.port << "\n" << std::flush;

    std::vector<uint8_t> extranonce1;
    size_t extranonce2_size = 4;
    double session_diff = std::max(1e-12, cfg.suggest_diff);
    bool authorized = false;

    auto send_line = [&](const std::string& json_line) {
      std::lock_guard<std::mutex> lk(sock_mu);
      return send_all(s, json_line);
    };

    // Handshake: subscribe -> authorize -> suggest_difficulty
    bool ok = send_line("{\"id\":1,\"method\":\"mining.subscribe\",\"params\":[\"luckynonce-cpp/1.0\"]}\n");
    if (ok) {
      std::ostringstream auth;
      auth << "{\"id\":2,\"method\":\"mining.authorize\",\"params\":[\""
           << minijson::escape(worker_user) << "\",\"x\"]}\n";
      ok = send_line(auth.str());
    }
    if (ok && cfg.suggest_diff > 0.0) {
      std::ostringstream sd;
      sd << "{\"id\":3,\"method\":\"mining.suggest_difficulty\",\"params\":[" << cfg.suggest_diff << "]}\n";
      send_line(sd.str());
    }

    std::string buf;
    char chunk[4096];
    while (ok && !g_stop.load(std::memory_order_relaxed)) {
#if defined(_WIN32)
      int n = recv(s, chunk, sizeof(chunk), 0);
#else
      ssize_t n = ::recv(s, chunk, sizeof(chunk), 0);
#endif
      if (n <= 0) break;
      buf.append(chunk, size_t(n));

      size_t nl;
      while ((nl = buf.find('\n')) != std::string::npos) {
        std::string line = buf.substr(0, nl);
        buf.erase(0, nl + 1);
        if (line.empty()) continue;

        minijson::Value msg;
        if (!minijson::parse(line, msg)) continue;

        const minijson::Value* idv = msg.get("id");
        const minijson::Value* methv = msg.get("method");
        const minijson::Value* resv = msg.get("result");
        const minijson::Value* errv = msg.get("error");
        const minijson::Value* paramsv = msg.get("params");

        if (methv && methv->type == minijson::Value::JStr) {
          const std::string& m = methv->str;
          if (m == "mining.set_difficulty" && paramsv && paramsv->type == minijson::Value::JArr && !paramsv->arr.empty()) {
            double nd = paramsv->arr[0].num;
            if (nd > 0.0 && std::isfinite(nd)) {
              session_diff = nd;
              Target256 st = diff_to_target(session_diff);
              std::lock_guard<std::mutex> lk(job_mu);
              current_job.difficulty = session_diff;
              current_job.share_target = st;
              // Clamp share target <= block target so winning blocks always pass share check
              if (current_job.generation > 0 && be_le(current_job.block_target.data(), st.data())) {
                // block_target <= st: normal
              } else if (current_job.generation > 0) {
                current_job.share_target = current_job.block_target;
              }
              if (current_job.generation > 0) {
                current_job.generation += 1;
                job_gen.store(current_job.generation, std::memory_order_release);
              }
            }
          } else if (m == "mining.notify" && paramsv && paramsv->type == minijson::Value::JArr && paramsv->arr.size() >= 8) {
            const auto& p = paramsv->arr;
            if (extranonce1.empty()) continue;
            StratumJob nj;
            nj.job_id = p[0].str;

            // Stratum prevhash: 8 x 4-byte BE chunks in reversed chunk order -> swap bytes within each chunk for internal order
            std::vector<uint8_t> sp_bytes;
            if (!hex_to_bytes(p[1].str, sp_bytes) || sp_bytes.size() != 32) continue;
            for (size_t c = 0; c < 8; ++c) {
              uint32_t w = read_be32(sp_bytes.data() + c * 4);
              write_le32(nj.prevhash_internal.data() + c * 4, w);
            }
            if (!hex_to_bytes(p[2].str, nj.coinb1)) continue;
            if (!hex_to_bytes(p[3].str, nj.coinb2)) continue;

            if (p[4].type == minijson::Value::JArr) {
              for (const auto& br : p[4].arr) {
                std::vector<uint8_t> b;
                if (hex_to_bytes(br.str, b) && b.size() == 32) {
                  std::array<uint8_t, 32> arr{};
                  std::memcpy(arr.data(), b.data(), 32);
                  nj.merkle_branch.push_back(arr);
                }
              }
            }

            nj.version = static_cast<uint32_t>(std::strtoul(p[5].str.c_str(), nullptr, 16));
            nj.nbits = static_cast<uint32_t>(std::strtoul(p[6].str.c_str(), nullptr, 16));
            nj.ntime_hex = p[7].str;
            nj.ntime = static_cast<uint32_t>(std::strtoul(p[7].str.c_str(), nullptr, 16));
            nj.extranonce1 = extranonce1;
            nj.extranonce2_size = extranonce2_size;
            nj.difficulty = session_diff;
            nj.block_target = bits_to_target(nj.nbits);
            nj.share_target = diff_to_target(session_diff);
            if (!be_le(nj.block_target.data(), nj.share_target.data())) {
              nj.share_target = nj.block_target;
            }

            uint64_t next_gen = job_gen.load(std::memory_order_relaxed) + 1;
            nj.generation = next_gen;
            {
              std::lock_guard<std::mutex> lk(job_mu);
              current_job = std::move(nj);
            }
            job_gen.store(next_gen, std::memory_order_release);
            if (authorized) {
              std::cout << "[job] id=" << current_job.job_id
                        << " nbits=" << u32_to_hex8(current_job.nbits)
                        << " txs_branch=" << current_job.merkle_branch.size()
                        << " diff=" << session_diff << "\n" << std::flush;
            }
          }
        } else if (idv && idv->type == minijson::Value::JNum) {
          uint64_t rid = static_cast<uint64_t>(idv->num);
          if (rid == 1 && resv && resv->type == minijson::Value::JArr && resv->arr.size() >= 2) {
            hex_to_bytes(resv->arr[1].str, extranonce1);
            if (resv->arr.size() >= 3 && resv->arr[2].num >= 1) {
              extranonce2_size = static_cast<size_t>(resv->arr[2].num);
            }
            std::cout << "[stratum] Subscribed extranonce1=" << bytes_to_hex(extranonce1.data(), extranonce1.size())
                      << " en2_bytes=" << extranonce2_size << "\n" << std::flush;
          } else if (rid == 2) {
            if (resv && resv->type == minijson::Value::JBool && resv->b) {
              authorized = true;
              std::cout << "[stratum] Authorized " << worker_user << " (joined LuckyNonce room)\n" << std::flush;
            } else {
              std::string err_msg = "Authorization rejected";
              if (errv && errv->type == minijson::Value::JArr && errv->arr.size() >= 2 && errv->arr[1].type == minijson::Value::JStr) {
                err_msg = errv->arr[1].str;
              }
              std::cerr << "[stratum] Auth error: " << err_msg << "\n";
              ok = false;
              g_stop.store(true, std::memory_order_relaxed);
            }
          } else if (rid >= 10) {
            if (resv && resv->type == minijson::Value::JBool && resv->b) {
              accepted_shares.fetch_add(1, std::memory_order_relaxed);
            } else {
              rejected_shares.fetch_add(1, std::memory_order_relaxed);
              std::string reason = "rejected";
              if (errv && errv->type == minijson::Value::JArr && errv->arr.size() >= 2) {
                reason = errv->arr[1].str;
              }
              std::cerr << "[share] Rejected (" << reason << ")\n";
            }
          }
        }
      }
    }

    job_gen.store(0, std::memory_order_release);
    {
      std::lock_guard<std::mutex> lk(sock_mu);
      active_sock = INVALID_SOCK;
    }
    close_socket(s);
    if (!g_stop.load(std::memory_order_relaxed)) {
      std::cerr << "[stratum] Disconnected — reconnecting in " << backoff_sec << "s\n";
      for (int i = 0; i < backoff_sec * 5 && !g_stop.load(std::memory_order_relaxed); ++i) {
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
      }
      backoff_sec = std::min(30, backoff_sec * 2);
    }
  }

  job_gen.store(0, std::memory_order_release);
  for (auto& w : workers) w.join();
  if (stats_thread.joinable()) stats_thread.join();

#if defined(_WIN32)
  WSACleanup();
#endif
  std::cout << "[luckynonce-miner] Stopped cleanly.\n";
  return 0;
}
