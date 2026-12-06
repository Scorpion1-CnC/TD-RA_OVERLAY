// tdnames STEAMID [STEAMID...]: the player names Remastered (ClientG.exe) holds for those
// Steam ids, as JSON {"<id>":"<name>",...}. Read-only (PROCESS_VM_READ).
//
// ClientG keeps players as { string name; uint64 steamId } where the string is a 16-byte
// buffer (the text itself when it fits in 15 chars, else a pointer to it), then u32 length
// and u32 capacity, and the Steam id right after: "Scorpion1\0..." 09 00 00 00 0f 00 00 00 <id>.
#include <windows.h>
#include <tlhelp32.h>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>
#include <map>

static DWORD FindProcess(const wchar_t* name) {
	HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0); PROCESSENTRY32W pe{ sizeof pe }; DWORD pid = 0;
	for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe)) if (!_wcsicmp(pe.szExeFile, name)) { pid = pe.th32ProcessID; break; }
	CloseHandle(snap); return pid;
}

static bool Printable(const char* s, uint32_t n) {
	for (uint32_t i = 0; i < n; i++) if ((uint8_t)s[i] < 32 || s[i] == 127) return false;
	return true;
}

// --live: the players of a live observed match. Remastered keeps each as
//   u32 tag | u32 | u64 SteamID | 16 bytes | UTF-16 name
// (tag ordered like the houses: lower tag = lower house number). UI text sometimes fits the
// same shape with a random "Steam id"; a real player's id also appears elsewhere in memory.
// Prints [{"steam":"...","name":"...","tag":n},...].
static bool g_all;   // --live all: keep pairs whose Steam id appears only once
static int LivePlayers() {
	DWORD pid = FindProcess(L"ClientG.exe");
	HANDLE h = pid ? OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, FALSE, pid) : nullptr;
	if (!h) { printf("[]\n"); return 1; }
	struct P { uint64_t at, id; uint32_t tag; std::string name; int seen = 0; uint32_t f[6] = {}; };
	std::vector<P> found;
	std::vector<std::pair<uint64_t, size_t>> regions;
	uint64_t addr = 0; MEMORY_BASIC_INFORMATION m; std::vector<uint8_t> buf;
	while (VirtualQueryEx(h, (void*)addr, &m, sizeof m) == sizeof m) {
		uint64_t next = (uint64_t)m.BaseAddress + m.RegionSize;
		if (m.State == MEM_COMMIT && m.Type == MEM_PRIVATE && (m.Protect & PAGE_READWRITE) && !(m.Protect & PAGE_GUARD) && m.RegionSize < (1ull << 30)) {
			regions.push_back({ (uint64_t)m.BaseAddress, (size_t)m.RegionSize });
			buf.resize(m.RegionSize); SIZE_T got = 0;
			if (ReadProcessMemory(h, m.BaseAddress, buf.data(), m.RegionSize, &got))
				// Record: u64 SteamID | 4 x u32 | wstring { 16-byte buffer (the text when cap <= 7,
				// else a pointer, often 32-bit), u32 len, u32 cap } | u32 X | u32 Y.
				for (size_t i = 0; i + 64 < got; i += 8) {
					uint64_t id = *(uint64_t*)&buf[i];
					// A Steam id, or (EA app players) any id when the record 64 bytes before or after has one.
					auto steamAt = [&](size_t j) { return j + 64 <= got && (*(uint64_t*)&buf[j] >> 32) == 0x01100001ull; };
					bool steam = (id >> 32) == 0x01100001ull;
					if (!steam && !(i >= 64 && steamAt(i - 64)) && !steamAt(i + 64)) continue;
					uint32_t len = *(uint32_t*)&buf[i + 40], cap = *(uint32_t*)&buf[i + 44];
					if (len < 2 || len > 32 || cap < len || cap > 64 || (cap & 7) != 7) continue;
					wchar_t w[40] = {};
					if (cap <= 7) memcpy(w, &buf[i + 24], len * 2);
					else {
						uint64_t p64 = *(uint64_t*)&buf[i + 24], p32 = *(uint32_t*)&buf[i + 24]; bool got2 = false;
						for (uint64_t p : { p64, p32 }) if (ReadProcessMemory(h, (void*)p, w, (len + 1) * 2, nullptr) && w[len] == 0) { got2 = true; break; }
						if (!got2) continue;
					}
					bool ok = true;
					for (uint32_t k = 0; k < len; k++) if (w[k] < 32 || (w[k] > 0x7e && w[k] < 0xa0)) ok = false;
					if (!ok) continue;
					char name[160] = {}; WideCharToMultiByte(CP_UTF8, 0, w, len, name, sizeof name - 1, nullptr, nullptr);
					uint32_t X = *(uint32_t*)&buf[i + 48];
					P rec{ (uint64_t)m.BaseAddress + i, id, X, name }; for (int k = 0; k < 4; k++) rec.f[k] = *(uint32_t*)&buf[i + 8 + k * 4]; rec.f[4] = X; rec.f[5] = *(uint32_t*)&buf[i + 52];
					if (!steam) rec.seen = 99;                  // EA app id: no Steam-id check
					found.push_back(rec);
				}
		}
		if (next <= addr) break; addr = next;
	}
	// Second pass: how often each candidate's Steam id appears anywhere.
	for (auto& [base, size] : regions) {
		buf.resize(size); SIZE_T got = 0;
		if (!ReadProcessMemory(h, (void*)base, buf.data(), size, &got)) continue;
		for (size_t i = 0; i + 8 <= got; i += 4) {
			uint64_t v = *(uint64_t*)&buf[i];
			if ((v >> 32) != 0x01100001ull) continue;
			for (auto& p : found) if (p.id == v) p.seen++;
		}
	}
	printf("[");
	bool first = true;
	for (auto& p : found) {
		if (p.seen < 2 && !g_all) continue;          // a coincidence, not a player
		std::string esc; for (char c : p.name) { if (c == '"' || c == '\\') esc += '\\'; esc += c; }
		printf("%s{\"at\":%llu,\"steam\":\"%llu\",\"name\":\"%s\",\"tag\":%u,\"slot\":%u,\"f\":[%u,%u,%u,%u,%u,%u]}", first ? "" : ",", (unsigned long long)p.at, (unsigned long long)p.id, esc.c_str(), p.tag, p.f[5], p.f[0], p.f[1], p.f[2], p.f[3], p.f[4], p.f[5]); first = false;
	}
	printf("]\n");
	return 0;
}

int wmain(int argc, wchar_t** argv) {
	std::map<uint64_t, std::map<std::string, int>> votes;
	struct Cand { uint64_t at, id; std::string name; };
	std::vector<Cand> cands;
	std::vector<uint64_t> want;
	if (argc > 1 && !wcscmp(argv[1], L"--live")) { g_all = argc > 2 && !wcscmp(argv[2], L"all"); return LivePlayers(); }
	for (int i = 1; i < argc; i++) want.push_back(_wcstoui64(argv[i], nullptr, 10));
	DWORD pid = FindProcess(L"ClientG.exe");
	HANDLE h = pid ? OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, FALSE, pid) : nullptr;
	if (!h || want.empty()) { printf("{}\n"); return 1; }
	uint64_t addr = 0; MEMORY_BASIC_INFORMATION m; std::vector<uint8_t> buf;
	while (VirtualQueryEx(h, (void*)addr, &m, sizeof m) == sizeof m) {
		uint64_t next = (uint64_t)m.BaseAddress + m.RegionSize;
		if (m.State == MEM_COMMIT && m.Type == MEM_PRIVATE && (m.Protect & PAGE_READWRITE) && !(m.Protect & PAGE_GUARD) && m.RegionSize < (1ull << 30)) {
			buf.resize(m.RegionSize); SIZE_T got = 0;
			if (ReadProcessMemory(h, m.BaseAddress, buf.data(), m.RegionSize, &got))
				for (size_t i = 24; i + 8 <= got; i += 8) {
					uint64_t id = *(uint64_t*)&buf[i];
					if ((id >> 32) != 0x01100001ull) continue;
					uint32_t len = *(uint32_t*)&buf[i - 8], cap = *(uint32_t*)&buf[i - 4];
					if (len == 0 || len > 64 || cap < len || cap > 1024) continue;
					std::string name;
					if (cap <= 15) { const char* s = (const char*)&buf[i - 24]; if (s[len] == 0 && Printable(s, len)) name.assign(s, len); }
					else {
						// Long names live elsewhere; the pointer is often only 32 bits wide here,
						// with leftover text in the upper half, so try both readings.
						uint64_t p64 = *(uint64_t*)&buf[i - 24], p32 = *(uint32_t*)&buf[i - 24];
						for (uint64_t p : { p64, p32 }) {
							char s[80] = {};
							if (ReadProcessMemory(h, (void*)p, s, len + 1, nullptr) && s[len] == 0 && Printable(s, len)) { name.assign(s, len); break; }
						}
					}
					if (!name.empty()) cands.push_back({ (uint64_t)m.BaseAddress + i, id, name });
				}
		}
		if (next <= addr) break; addr = next;
	}
	// The player list is an array with one entry every 64 bytes: trust a pair only when
	// another pair sits 64 bytes before or after it (other structs also put a short string,
	// e.g. "TD", right before a Steam id).
	for (auto& c : cands) {
		bool inArray = false;
		for (auto& o : cands) if (o.at == c.at + 0x40 || o.at + 0x40 == c.at) inArray = true;
		bool wanted = want.size() == 1 && want[0] == 0; for (auto w : want) if (w == c.id) wanted = true;
		if (inArray && wanted) votes[c.id][c.name]++;
	}
	// --list: every name/id pair that sits in an array, with the 8 ints after the id
	// (team, local player, ...), to work out which entry is which house in a live game.
	// tdnames 1: every name/id pair anywhere (no array check), one line per pair.
	if (want.size() == 1 && want[0] == 1) {
		for (auto& c : cands) {
			int32_t f[6] = {}; ReadProcessMemory(h, (void*)(c.at + 8), f, sizeof f, nullptr);
			printf("%016llx %llu %-34s %d %d %d %d %d %d\n", (unsigned long long)c.at, (unsigned long long)c.id, c.name.c_str(), f[0], f[1], f[2], f[3], f[4], f[5]);
		}
		return 0;
	}
	if (want.size() == 1 && want[0] == 0) {
		for (auto& c : cands) {
			bool inArray = false;
			for (auto& o : cands) if (o.at == c.at + 0x40 || o.at + 0x40 == c.at) inArray = true;
			if (!inArray) continue;
			int32_t f[8] = {}; ReadProcessMemory(h, (void*)(c.at + 8), f, sizeof f, nullptr);
			printf("%016llx %llu %-34s", (unsigned long long)c.at, (unsigned long long)c.id, c.name.c_str());
			for (int k = 0; k < 8; k++) printf(" %d", f[k]);
			printf("\n");
		}
		return 0;
	}
	// JSON out: the name seen most often for each id.
	printf("{");
	bool first = true;
	for (auto& [id, names] : votes) {
		std::string best; int n = 0; for (auto& [nm, c] : names) if (c > n) { best = nm; n = c; }
		std::string esc; for (char c : best) { if (c == '"' || c == '\\') esc += '\\'; esc += c; }
		printf("%s\"%llu\":\"%s\"", first ? "" : ",", (unsigned long long)id, esc.c_str()); first = false;
	}
	printf("}\n");
	return 0;
}






