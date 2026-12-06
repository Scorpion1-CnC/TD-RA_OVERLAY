// tdstream OUT.bin: copies every replay frame chunk ("CH" + 36-byte header + zlib data,
// the same chunks a .Replay file is made of) found in ClientG.exe's memory into OUT.bin,
// one after another, skipping exact duplicates. Read-only (PROCESS_VM_READ).
// A live observer stream arrives as these chunks; the overlay rebuilds the match from them.
#include <windows.h>
#include <tlhelp32.h>
#include <cstdio>
#include <share.h>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>
#include <unordered_set>

static DWORD FindProcess(const wchar_t* name) {
	HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0); PROCESSENTRY32W pe{ sizeof pe }; DWORD pid = 0;
	for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe)) if (!_wcsicmp(pe.szExeFile, name)) { pid = pe.th32ProcessID; break; }
	CloseHandle(snap); return pid;
}

static uint64_t Hash(const uint8_t* p, size_t n) {
	uint64_t h = 1469598103934665603ull;
	for (size_t i = 0; i < n; i++) { h ^= p[i]; h *= 1099511628211ull; }
	return h ^ n;
}

// Copies new chunks from one memory region; returns how many were new.
static size_t ScanRegion(HANDLE h, uint64_t base, size_t size, std::vector<uint8_t>& buf, std::unordered_set<uint64_t>& seen, FILE* out, size_t& bytes) {
	buf.resize(size); SIZE_T got = 0;
	if (!ReadProcessMemory(h, (void*)base, buf.data(), size, &got)) return 0;
	size_t fresh = 0;
	for (size_t i = 0; i + 40 < got; i++) {
		if (buf[i] != 'C' || buf[i + 1] != 'H' || buf[i + 36] != 0x78) continue;
		uint8_t z = buf[i + 37];
		if (z != 0x01 && z != 0x5e && z != 0x9c && z != 0xda) continue;
		uint32_t clen = *(uint32_t*)&buf[i + 16];
		if (clen < 4 || clen > 8u << 20 || i + 36 + clen > got) continue;
		if (seen.insert(Hash(&buf[i], 36 + clen)).second) { if (out) fwrite(&buf[i], 1, 36 + clen, out); fresh++; bytes += 36 + clen; }
		i += 35 + clen;
	}
	return fresh;
}

struct Region { uint64_t base; size_t size; };
static std::vector<Region> Regions(HANDLE h) {
	std::vector<Region> out; uint64_t addr = 0; MEMORY_BASIC_INFORMATION m;
	while (VirtualQueryEx(h, (void*)addr, &m, sizeof m) == sizeof m) {
		uint64_t next = (uint64_t)m.BaseAddress + m.RegionSize;
		if (m.State == MEM_COMMIT && (m.Type == MEM_PRIVATE || m.Type == MEM_MAPPED) && !(m.Protect & (PAGE_GUARD | PAGE_NOACCESS)) && m.RegionSize < (1ull << 31))
			out.push_back({ (uint64_t)m.BaseAddress, (size_t)m.RegionSize });
		if (next <= addr) break; addr = next;
	}
	return out;
}

// tdstream OUT.bin            one pass
// tdstream OUT.bin --watch    keep polling (append): regions that held chunks every 300 ms,
//                             the whole process every 5 s; prints a status line per second.
int wmain(int argc, wchar_t** argv) {
	if (argc < 2) { fprintf(stderr, "usage: tdstream OUT.bin [--watch]\n"); return 2; }
	bool watch = false, freshStart = false;
	for (int i = 2; i < argc; i++) { if (!wcscmp(argv[i], L"--watch")) watch = true; if (!wcscmp(argv[i], L"--fresh")) freshStart = true; }
	FILE* out = _wfsopen(argv[1], watch ? L"ab" : L"wb", _SH_DENYNO);   // readable while capturing
	if (!out) return 1;
	std::unordered_set<uint64_t> seen;
	size_t chunks = 0, bytes = 0;
	std::vector<uint8_t> buf;
	// --watch: the overlay may be started before Remastered, and Remastered may be restarted:
	// wait for ClientG, capture until it closes, then wait for it again.
	for (;;) {
	DWORD pid = FindProcess(L"ClientG.exe");
	HANDLE h = pid ? OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION | SYNCHRONIZE, FALSE, pid) : nullptr;
	if (!h) {
		if (!watch) { fprintf(stderr, "ClientG not running\n"); fclose(out); return 1; }
		Sleep(2000); continue;
	}
	std::vector<Region> hot;                       // regions where chunks turned up
	DWORD lastFull = 0, lastPrint = GetTickCount();
	// --fresh: chunks already in memory (old replays, the previous match) are not this match.
	if (freshStart) { size_t b0 = 0; for (auto& r : Regions(h)) ScanRegion(h, r.base, r.size, buf, seen, nullptr, b0); }
	do {
		DWORD now = GetTickCount();
		// whole-process rescan: every 5 s while a stream is coming in, every 15 s while idle (CPU)
		if (!lastFull || now - lastFull > (hot.empty() ? 15000u : 5000u)) {
			lastFull = now; hot.clear();
			for (auto& r : Regions(h)) { size_t n = ScanRegion(h, r.base, r.size, buf, seen, out, bytes); chunks += n; if (n) hot.push_back(r); }
		} else {
			for (auto& r : hot) chunks += ScanRegion(h, r.base, r.size, buf, seen, out, bytes);
		}
		fflush(out);
		if (watch && GetTickCount() - lastPrint >= 1000) { lastPrint = GetTickCount(); { size_t mb = 0; for (auto& r : hot) mb += r.size >> 20; printf("{\"chunks\":%zu,\"bytes\":%zu,\"hot\":%zu,\"hotMB\":%zu}\n", chunks, bytes, hot.size(), mb); } fflush(stdout); }
		if (watch) Sleep(100);
	} while (watch && WaitForSingleObject(h, 0) == WAIT_TIMEOUT);
	CloseHandle(h);
	if (!watch) break;
	}
	fclose(out);
	if (!watch) printf("{\"chunks\":%zu,\"bytes\":%zu}\n", chunks, bytes);
	return 0;
}



