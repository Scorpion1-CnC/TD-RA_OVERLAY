// tdclock: follows the Remastered replay clock in ClientG.exe (read-only) and writes
// scans\clock.json for the overlay server:
//   { "t": replay seconds, "total": replay length shown, "at": epoch ms, "playing": bool, "rate": speed }
//
// The replay screen shows "<elapsed>" beside "<total>" (e.g. "0:38" "4:17"), as UTF-16
// text pairs 16 bytes apart. Remastered writes a NEW pair every time the second changes
// and leaves old ones behind, so this watches for pairs that appear (or change): the
// newest one is the current time. Only memory regions that hold such pairs are re-read,
// a few times a second; the whole process is rescanned every few seconds for new ones.
// Read-only: PROCESS_VM_READ only.
#include <windows.h>
#include <tlhelp32.h>
#include <cstdio>
#include <cstdint>
#include <string>
#include <vector>
#include <unordered_map>
#include <set>
#include <thread>
#include <mutex>
#include <atomic>

static DWORD FindProcess(const wchar_t* name) {
	HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0); PROCESSENTRY32W pe{ sizeof pe }; DWORD pid = 0;
	for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe)) if (!_wcsicmp(pe.szExeFile, name)) { pid = pe.th32ProcessID; break; }
	CloseHandle(snap); return pid;
}

// m:ss or h:mm:ss (at most 2 digits per part), NUL-terminated. Returns seconds or -1.
static int ParseClock(const uint8_t* p, size_t avail) {
	int secs = 0, v = 0, digits = 0, parts = 0;
	for (size_t k = 0; k * 2 + 1 < avail && k < 9; k++) {
		wchar_t c = (wchar_t)(p[k * 2] | (p[k * 2 + 1] << 8));
		if (c >= L'0' && c <= L'9') { v = v * 10 + (c - L'0'); if (++digits > 2) return -1; }
		else if (c == L':' && digits) { secs = secs * 60 + v; v = 0; digits = 0; parts++; }
		else if (c == 0) return parts >= 1 && parts <= 2 && digits == 2 ? secs * 60 + v : -1;
		else return -1;
	}
	return -1;
}

struct Pair { int elapsed, total; };

// "mm:ss" / "h:mm:ss" at p, ending at any non-clock character; returns seconds and sets len (chars).
static int ParseClockAt(const uint8_t* p, size_t avail, int& len) {
	int secs = 0, v = 0, digits = 0, parts = 0, k = 0;
	for (; (size_t)k * 2 + 1 < avail && k < 9; k++) {
		if (p[k * 2 + 1]) break;
		char c = (char)p[k * 2];
		if (c >= '0' && c <= '9') { v = v * 10 + (c - '0'); if (++digits > 2) return -1; }
		else if (c == ':' && digits) { secs = secs * 60 + v; v = 0; digits = 0; parts++; }
		else break;
	}
	len = k;
	return parts >= 1 && parts <= 2 && digits == 2 ? secs * 60 + v : -1;
}

// Every replay clock text in a block of memory, keyed by address: "00:38 / 04:17" (UTF-16).
static void PairsIn(const uint8_t* b, size_t n, uint64_t base, std::unordered_map<uint64_t, Pair>& out) {
	static const uint8_t sep[] = { ' ', 0, '/', 0, ' ', 0 };
	for (size_t i = 2; i + 40 < n; i += 2) {
		if (b[i] < '0' || b[i] > '9' || b[i + 1]) continue;
		if (b[i - 2] >= '0' && b[i - 2] <= ':' && !b[i - 1]) continue;
		int len = 0, e = ParseClockAt(b + i, n - i, len); if (e < 0) continue;
		size_t j = i + (size_t)len * 2;
		if (memcmp(b + j, sep, sizeof sep)) continue;
		int len2 = 0, t = ParseClockAt(b + j + sizeof sep, n - j - sizeof sep, len2);
		if (t > 0 && e <= t) out[base + i] = { e, t };
	}
}

struct Region { uint64_t base; size_t size; };

static std::vector<Region> RegionsWithPairs(HANDLE h) {
	std::vector<Region> out;
	uint64_t addr = 0; MEMORY_BASIC_INFORMATION m; std::vector<uint8_t> buf;
	while (VirtualQueryEx(h, (void*)addr, &m, sizeof m) == sizeof m) {
		uint64_t next = (uint64_t)m.BaseAddress + m.RegionSize;
		if (m.State == MEM_COMMIT && m.Type == MEM_PRIVATE && (m.Protect & PAGE_READWRITE) && !(m.Protect & PAGE_GUARD) && m.RegionSize < (1ull << 30)) {
			buf.resize(m.RegionSize); SIZE_T got = 0;
			if (ReadProcessMemory(h, m.BaseAddress, buf.data(), m.RegionSize, &got)) {
				std::unordered_map<uint64_t, Pair> p; PairsIn(buf.data(), got, (uint64_t)m.BaseAddress, p);
				if (!p.empty()) out.push_back({ (uint64_t)m.BaseAddress, (size_t)got });
			}
		}
		if (next <= addr) break; addr = next;
	}
	return out;
}

static DWORD g_pausedSince;
static uint64_t EpochMs() {
	FILETIME ft; GetSystemTimeAsFileTime(&ft);
	return ((((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime) - 116444736000000000ull) / 10000;
}
static uint64_t g_tickAt;          // epoch ms when the shown second last changed: t is exact at that moment
// "at" = this write (heartbeat), "tickAt" = when t became the current second.
static void Write(const std::wstring& path, int t, int total, bool playing, double rate) {
	DWORD pausedMs = playing || !g_pausedSince ? 0 : GetTickCount() - g_pausedSince;
	uint64_t ms = EpochMs();
	char json[300];
	snprintf(json, sizeof json, "{\"t\":%d,\"total\":%d,\"at\":%llu,\"tickAt\":%llu,\"playing\":%s,\"rate\":%.3f,\"pausedMs\":%lu}", t, total, (unsigned long long)ms, (unsigned long long)(g_tickAt ? g_tickAt : ms), playing ? "true" : "false", rate, pausedMs);
	std::wstring tmp = path + L".tmp";
	FILE* f = nullptr; if (_wfopen_s(&f, tmp.c_str(), L"wb") || !f) return;
	fputs(json, f); fclose(f);
	MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING);
}

int wmain(int argc, wchar_t** argv) {
	std::wstring out = argc > 1 ? argv[1] : L"clock.json";
	bool verbose = argc > 2;
	if (verbose) setvbuf(stdout, nullptr, _IONBF, 0);
	for (;;) {
		DWORD pid = FindProcess(L"ClientG.exe");
		if (!pid) { Sleep(3000); continue; }
		// SYNCHRONIZE lets the loop below notice the game closing (WaitForSingleObject).
		HANDLE h = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION | SYNCHRONIZE, FALSE, pid);
		if (verbose) printf("ClientG pid %lu, handle %p\n", pid, (void*)h);
		if (!h) { Sleep(3000); continue; }
		// The whole-process search for regions holding clock text runs on its own thread
		// every 15 s, so the 10-a-second reads below never stall (a stall skipped seconds).
		std::mutex mu; std::vector<Region> found; bool haveFound = false; std::atomic<bool> stop{ false };
		std::thread scanner([&] {
			while (!stop) {
				auto r = RegionsWithPairs(h);
				{ std::lock_guard<std::mutex> g(mu); found = std::move(r); haveFound = true; }
				for (int i = 0; i < 150 && !stop; i++) Sleep(100);
			}
		});
		std::vector<Region> regions; std::set<uint64_t> regionBases;
		std::unordered_map<uint64_t, Pair> known;
		bool seeded = false;
		int cur = -1, total = -1; DWORD lastNew = 0, lastTick = 0; double rate = 1; bool paused = true;
		std::vector<uint8_t> buf;
		while (WaitForSingleObject(h, 0) == WAIT_TIMEOUT) {
			DWORD now = GetTickCount();
			std::set<uint64_t> fresh;                            // regions read for the first time this pass
			{
				std::lock_guard<std::mutex> g(mu);
				if (haveFound) {
					haveFound = false;
					for (auto& r : found) if (!regionBases.count(r.base ^ ((uint64_t)r.size << 44))) fresh.insert(r.base);
					regions = found; regionBases.clear(); for (auto& r : regions) regionBases.insert(r.base ^ ((uint64_t)r.size << 44));   // base+size: a grown region is fresh too
					if (verbose) printf("%zu regions with clock text (%zu new)\n", regions.size(), fresh.size());
				}
			}
			if (regions.empty()) { Sleep(200); continue; }
			std::unordered_map<uint64_t, Pair> seen;
			std::set<uint64_t> oldPairs;                         // pairs from fresh regions: already there, not new
			for (auto& r : regions) {
				buf.resize(r.size); SIZE_T got = 0;
				if (!ReadProcessMemory(h, (void*)r.base, buf.data(), r.size, &got)) continue;
				if (fresh.count(r.base)) { std::unordered_map<uint64_t, Pair> p; PairsIn(buf.data(), got, r.base, p); for (auto& kv : p) { oldPairs.insert(kv.first); seen.insert(kv); } }
				else PairsIn(buf.data(), got, r.base, seen);
			}
			// New or changed pairs are what the replay screen just wrote.
			int newest = -1, newTotal = -1, count = 0;
			for (auto& [a, p] : seen) {
				if (oldPairs.count(a)) continue;
				auto it = known.find(a);
				if (it != known.end() && it->second.elapsed == p.elapsed && it->second.total == p.total) continue;
				count++;
				if (p.elapsed > newest) { newest = p.elapsed; newTotal = p.total; }
			}
			known.swap(seen);
			if (!seeded) { seeded = true; Sleep(100); continue; }       // everything is "new" on the first pass
			now = GetTickCount();
			// The screen rewrites the same text even while paused, so "playing" means the
			// second itself changed recently, not that new copies appeared.
			if (newest >= 0 && count <= 8 && newest != cur) {   // a tick writes 1-4 copies; more is old text a rescan turned up
				if (newest == cur + 1 && lastTick && now - lastTick < 5000) rate = rate * 0.6 + (1000.0 / (now - lastTick)) * 0.4;
				lastTick = now; g_tickAt = EpochMs();
				cur = newest; total = newTotal; lastNew = now; paused = false; g_pausedSince = 0;
				Write(out, cur, total, true, rate);
				if (verbose) printf("%d s / %d s (x%.2f, %d new)\n", cur, total, rate, count);
			} else if (!paused && cur >= 0 && now - lastTick > (DWORD)(1600 / (rate > 0.2 ? rate : 0.2))) {
				paused = true; g_pausedSince = now;
				Write(out, cur, total, false, rate);
				if (verbose) printf("paused at %d s\n", cur);
			}
			static DWORD beat;
			if (cur >= 0 && now - beat > 2000) { beat = now; Write(out, cur, total, !paused, rate); }   // heartbeat
			Sleep(100);
		}
		stop = true; scanner.join();
		CloseHandle(h);
	}
}

