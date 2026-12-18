# LuckyNonce Native Stratum v1 CPU Miner (`luckynonce-miner.cpp`)

Zero-dependency C++17 Stratum v1 CPU miner with:
- **Hardware SHA-256 + midstate precomputation** (`arm_shani` on Apple Silicon / ARMv8 Crypto, `SHA-NI` on modern x86-64, or portable scalar fallback)
- **OS Core Pinning / P-Core QoS** (`QOS_CLASS_USER_INTERACTIVE` + Mach thread affinity on macOS, `pthread_setaffinity_np` on Linux, `SetThreadAffinityMask` on Windows)
- **Zero-auth Stratum v1 over TCP** — automatically joins a shared 15-miner room on LuckyNonce (`0%` site fee) using your Bitcoin payout address

---

## Build

### macOS (Apple Silicon / Intel)
```bash
c++ -O3 -std=c++17 -mcpu=native -pthread miner/luckynonce-miner.cpp -o miner/luckynonce-miner
```
*(If your compiler reports `-mcpu=native` unsupported on Intel Mac, use `-march=native`.)*

### Linux (x86-64 / ARM64)
```bash
g++ -O3 -std=c++17 -march=native -pthread miner/luckynonce-miner.cpp -o miner/luckynonce-miner
```

### Windows (MinGW-w64 / MSYS2)
```bash
g++ -O3 -std=c++17 -march=native -pthread miner/luckynonce-miner.cpp -o miner/luckynonce-miner.exe -lws2_32
```

---

## Quick Verification & Benchmark

```bash
# Verify hardware SHA-256 + midstate against Genesis & Block #100,000
./miner/luckynonce-miner --selftest

# Measure native multi-core MH/s on your CPU (5s default)
./miner/luckynonce-miner --bench 5
```

---

## Connect to LuckyNonce

```bash
# Connect to a local LuckyNonce server (e.g. Mainnet preview on port 3335, Testnet4 on 3334, or Signet on 3333)
./miner/luckynonce-miner --address bc1q...your_self_custody_address --host 127.0.0.1 --port 3335
```

Once connected, open LuckyNonce in your browser with that **same address** to see your live verified C++ hashrate, room slot, and block transactions.

### Options
| Flag | Default | Description |
| :--- | :--- | :--- |
| `--address <addr>` | *(required)* | Your self-custody Bitcoin payout address |
| `--host <host>` | `127.0.0.1` | LuckyNonce Stratum host (e.g. `luckynonce.com`) |
| `--port <port>` | `3333` | LuckyNonce Stratum TCP port |
| `--worker <name>` | `cpp1` | Worker suffix (`<address>.<worker>`) |
| `--threads <n>` | all cores | Number of mining threads |
| `--diff <d>` | `0.1` | Suggested initial share difficulty |
| `--no-pin` | off | Disable OS core pinning / Performance-core QoS |
| `--selftest` | — | Run Genesis & Block #100,000 hash checks |
| `--bench [sec]` | `5` | Standalone multi-core MH/s benchmark |

> **Thermal Warning:** Running all CPU cores at 100% for extended periods generates sustained heat and can wear or overheat laptops/desktops over time. Use `--threads` to cap core count (e.g. `--threads 4`) and monitor temperatures.
