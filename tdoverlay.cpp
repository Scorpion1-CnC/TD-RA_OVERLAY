// tdoverlay: the observer overlay drawn over the Remastered window.
//
// A see-through, click-through, always-on-top window that sits exactly on ClientG's
// window and shows the overlay page (served by tools/overlay-server.mts) through
// WebView2 with a transparent background. DirectComposition hosting + a window with
// no redirection bitmap give real per-pixel transparency. It is shown only while
// Remastered is the foreground window, so it never covers anything else.
//
//   tdoverlay [--url URL] [--selftest out.png]
//
// --selftest renders the page off-screen and saves a picture of it, then exits.
#include <windows.h>
#include <tlhelp32.h>
#include <dcomp.h>
#include <wrl.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <string>
#include <cstdio>
#include <share.h>
#include "sdk/webview2/pkg/build/native/include/WebView2.h"

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "dcomp.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "version.lib")
#pragma comment(lib, "sdk/webview2/pkg/build/native/x64/WebView2LoaderStatic.lib")

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Callback;

static HWND g_hwnd;
static ComPtr<ICoreWebView2CompositionController> g_comp;
static ComPtr<ICoreWebView2Controller> g_ctrl;
static ComPtr<ICoreWebView2> g_view;
static ComPtr<IDCompositionDevice> g_dcomp;
static ComPtr<IDCompositionTarget> g_target;
static ComPtr<IDCompositionVisual> g_visual;
static std::wstring g_url = L"http://127.0.0.1:4646/?screen=1";
static std::wstring g_selftest;
static bool g_loaded;

// Logs to stderr and to scans\tdoverlay.log beside the exe: what happened over the game.
static void Log(const char* fmt, ...) {
	static FILE* file;
	if (!file) {
		wchar_t p[MAX_PATH]; GetModuleFileNameW(nullptr, p, MAX_PATH);
		std::wstring dir(p); dir = dir.substr(0, dir.find_last_of(L'\\')) + L"\\scans";
		CreateDirectoryW(dir.c_str(), nullptr);
		file = _wfsopen((dir + L"\\tdoverlay.log").c_str(), L"a", _SH_DENYNO);   // readable while running
	}
	SYSTEMTIME t; GetLocalTime(&t);
	char line[600]; va_list a; va_start(a, fmt); vsnprintf(line, sizeof line, fmt, a); va_end(a);
	fprintf(stderr, "%s\n", line); fflush(stderr);
	if (file) { fprintf(file, "%02d:%02d:%02d %s\n", t.wHour, t.wMinute, t.wSecond, line); fflush(file); }
}

// Remastered's main window: the largest visible top-level window of ClientG.exe.
struct Find { DWORD pid; HWND best; LONG area; };
static BOOL CALLBACK EnumWin(HWND h, LPARAM lp) {
	auto* f = (Find*)lp; DWORD pid = 0; GetWindowThreadProcessId(h, &pid);
	if (pid != f->pid || !IsWindowVisible(h) || GetWindow(h, GW_OWNER)) return TRUE;
	RECT r; GetWindowRect(h, &r); LONG area = (r.right - r.left) * (r.bottom - r.top);
	if (area > f->area) { f->area = area; f->best = h; }
	return TRUE;
}
static HWND GameWindow() {
	static DWORD pid; static DWORD checked;
	if (!pid || GetTickCount() - checked > 5000) {
		pid = 0; checked = GetTickCount();
		HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0); PROCESSENTRY32W pe{ sizeof pe };
		for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe)) if (!_wcsicmp(pe.szExeFile, L"ClientG.exe")) { pid = pe.th32ProcessID; break; }
		CloseHandle(snap);
	}
	if (!pid) return nullptr;
	Find f{ pid, nullptr, 0 }; EnumWindows(EnumWin, (LPARAM)&f);
	return f.best;
}

static void Resize() {
	if (!g_ctrl) return;
	RECT rc; GetClientRect(g_hwnd, &rc);
	g_ctrl->put_Bounds(rc);
}

// Every 250 ms: sit on the game's client area while it is in front, hide otherwise.
static void Follow() {
	HWND game = GameWindow();
	bool show = false;
	if (game && !IsIconic(game)) {
		DWORD fgPid = 0, gamePid = 0;
		GetWindowThreadProcessId(GetForegroundWindow(), &fgPid);
		GetWindowThreadProcessId(game, &gamePid);
		show = fgPid == gamePid;
	}
	if (!show) { if (IsWindowVisible(g_hwnd)) { ShowWindow(g_hwnd, SW_HIDE); Log("hide (game not in front)"); } return; }
	RECT rc; GetClientRect(game, &rc);
	POINT tl{ 0, 0 }; ClientToScreen(game, &tl);
	RECT now; GetWindowRect(g_hwnd, &now);
	int w = rc.right, h = rc.bottom;
	if (now.left != tl.x || now.top != tl.y || now.right - now.left != w || now.bottom - now.top != h || !IsWindowVisible(g_hwnd)) {
		BOOL ok = SetWindowPos(g_hwnd, HWND_TOPMOST, tl.x, tl.y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
		Resize();
		// QUNS_RUNNING_D3D_FULL_SCREEN (3) = exclusive fullscreen: no window can draw over the game then.
		QUERY_USER_NOTIFICATION_STATE q = QUNS_ACCEPTS_NOTIFICATIONS; SHQueryUserNotificationState(&q);
		Log("show over game at %d,%d %dx%d: SetWindowPos %s, visible %d, notification state %d%s, game topmost %d",
			tl.x, tl.y, w, h, ok ? "ok" : "FAILED", IsWindowVisible(g_hwnd), (int)q, q == QUNS_RUNNING_D3D_FULL_SCREEN ? " (EXCLUSIVE FULLSCREEN)" : "",
			(GetWindowLongW(game, GWL_EXSTYLE) & WS_EX_TOPMOST) ? 1 : 0);
		if (g_ctrl) g_ctrl->put_IsVisible(TRUE);           // make sure the page draws after being hidden
		if (g_dcomp) g_dcomp->Commit();
		SetTimer(g_hwnd, 4, 2000, nullptr);                // self-check once it has had time to draw
	}
	// The game can put itself above us again (it is topmost too, and rises when clicked):
	// if it is anywhere above us in the z-order, go back on top.
	for (HWND above = GetWindow(g_hwnd, GW_HWNDPREV); above; above = GetWindow(above, GW_HWNDPREV)) {
		if (above != game) continue;
		static int raised;
		SetWindowPos(g_hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
		if (raised++ < 20) Log("game was above the overlay: raised it again");
		break;
	}
}

// --probe: picture of what THIS window really composes (PrintWindow with full content),
// with the same styles it has over the game. Only our own window is captured.
static bool g_probe;
static void SaveProbe() {
	RECT rc; GetClientRect(g_hwnd, &rc); int w = rc.right, h = rc.bottom;
	BITMAPINFO bi{}; bi.bmiHeader = { sizeof(BITMAPINFOHEADER), w, -h, 1, 32, BI_RGB };
	void* bits = nullptr; HDC screen = GetDC(nullptr), mem = CreateCompatibleDC(screen);
	HBITMAP bmp = CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
	HGDIOBJ old = SelectObject(mem, bmp);
	BOOL ok = PrintWindow(g_hwnd, mem, 2 /* PW_RENDERFULLCONTENT */);
	int lit = 0; for (int i = 0; i < w * h; i++) if (((uint32_t*)bits)[i] & 0x00ffffff) lit++;
	Log("probe: PrintWindow %s, %d of %d pixels drawn", ok ? "ok" : "FAILED", lit, w * h);
	BITMAPFILEHEADER fh{ 0x4D42, (DWORD)(sizeof fh + sizeof bi.bmiHeader + w * h * 4), 0, 0, (DWORD)(sizeof fh + sizeof bi.bmiHeader) };
	FILE* f = nullptr; _wfopen_s(&f, g_selftest.c_str(), L"wb");
	if (f) { fwrite(&fh, sizeof fh, 1, f); fwrite(&bi.bmiHeader, sizeof bi.bmiHeader, 1, f); fwrite(bits, 4, (size_t)w * h, f); fclose(f); }
	SelectObject(mem, old); DeleteObject(bmp); DeleteDC(mem); ReleaseDC(nullptr, screen);
	PostQuitMessage(lit ? 0 : 7);
}

// While shown over the game: how many pixels this window composes (its own content
// only, never the game), whether WebView2 thinks it is visible, and what the page shows.
static void LiveCheck() {
	RECT rc; GetClientRect(g_hwnd, &rc); int w = rc.right, h = rc.bottom;
	BITMAPINFO bi{}; bi.bmiHeader = { sizeof(BITMAPINFOHEADER), w, -h, 1, 32, BI_RGB };
	void* bits = nullptr; HDC screen = GetDC(nullptr), mem = CreateCompatibleDC(screen);
	HBITMAP bmp = CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
	HGDIOBJ old = SelectObject(mem, bmp);
	BOOL ok = PrintWindow(g_hwnd, mem, 2 /* PW_RENDERFULLCONTENT */);
	int lit = 0; if (bits) for (int i = 0; i < w * h; i++) if (((uint32_t*)bits)[i] & 0x00ffffff) lit++;
	SelectObject(mem, old); DeleteObject(bmp); DeleteDC(mem); ReleaseDC(nullptr, screen);
	BOOL vis = FALSE; if (g_ctrl) g_ctrl->get_IsVisible(&vis);
	BYTE alpha = 0; DWORD flags = 0; COLORREF key = 0; GetLayeredWindowAttributes(g_hwnd, &key, &alpha, &flags);
	Log("check: window visible %d, webview visible %d, PrintWindow %s, %d of %d pixels drawn, layered alpha %u flags %lu",
		IsWindowVisible(g_hwnd), vis, ok ? "ok" : "failed", lit, w * h, alpha, flags);
	if (g_view) g_view->ExecuteScript(
		L"JSON.stringify({hidden: document.getElementById('stage').classList.contains('hidden'), clock: document.getElementById('clock').textContent,"
		L" w: innerWidth, h: innerHeight, scale: document.getElementById('stage').style.transform, vis: document.visibilityState, names: [...document.querySelectorAll('.plate .name')].map(e => e.textContent)})",
		Callback<ICoreWebView2ExecuteScriptCompletedHandler>([](HRESULT hr, LPCWSTR json) -> HRESULT {
			char buf[500] = {}; if (json) WideCharToMultiByte(CP_UTF8, 0, json, -1, buf, sizeof buf - 1, nullptr, nullptr);
			Log("check: page %s (0x%08lx)", buf, hr);
			return S_OK;
		}).Get());
}

static void SaveSelftest() {
	if (g_probe) { SaveProbe(); return; }
	ComPtr<IStream> stream;
	if (FAILED(SHCreateStreamOnFileEx(g_selftest.c_str(), STGM_CREATE | STGM_WRITE, FILE_ATTRIBUTE_NORMAL, TRUE, nullptr, &stream))) { Log("cannot write %ls", g_selftest.c_str()); PostQuitMessage(2); return; }
	g_view->CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, stream.Get(),
		Callback<ICoreWebView2CapturePreviewCompletedHandler>([stream](HRESULT hr) -> HRESULT {
			stream->Commit(STGC_DEFAULT);
			Log("selftest capture: 0x%08lx", hr);
			PostQuitMessage(SUCCEEDED(hr) ? 0 : 3);
			return S_OK;
		}).Get());
}

static LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM wp, LPARAM lp) {
	switch (m) {
	case WM_TIMER:
		if (wp == 1 && g_selftest.empty()) Follow();
		if (wp == 2) { KillTimer(h, 2); SaveSelftest(); }
		if (wp == 4) { KillTimer(h, 4); LiveCheck(); }
		return 0;
	case WM_SIZE: Resize(); return 0;
	case WM_NCHITTEST: return HTTRANSPARENT;
	case WM_MOUSEACTIVATE: return MA_NOACTIVATE;
	case WM_DESTROY: PostQuitMessage(0); return 0;
	}
	return DefWindowProcW(h, m, wp, lp);
}

static HRESULT StartWebView() {
	wchar_t data[MAX_PATH]; SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, 0, data);
	std::wstring folder = std::wstring(data) + (g_selftest.empty() ? L"\\TDObserverOverlay" : L"\\TDObserverOverlay-selftest");
	return CreateCoreWebView2EnvironmentWithOptions(nullptr, folder.c_str(), nullptr,
		Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>([](HRESULT hr, ICoreWebView2Environment* env) -> HRESULT {
			if (FAILED(hr)) { Log("WebView2 environment failed: 0x%08lx (is the WebView2 Runtime installed?)", hr); PostQuitMessage(4); return hr; }
			ComPtr<ICoreWebView2Environment3> env3;
			if (FAILED(env->QueryInterface(IID_PPV_ARGS(&env3)))) { Log("WebView2 runtime too old for composition hosting"); PostQuitMessage(4); return E_NOINTERFACE; }
			return env3->CreateCoreWebView2CompositionController(g_hwnd,
				Callback<ICoreWebView2CreateCoreWebView2CompositionControllerCompletedHandler>([](HRESULT hr, ICoreWebView2CompositionController* comp) -> HRESULT {
					if (FAILED(hr)) { Log("composition controller failed: 0x%08lx", hr); PostQuitMessage(4); return hr; }
					g_comp = comp;
					g_comp.As(&g_ctrl);
					g_ctrl->get_CoreWebView2(&g_view);
					// Transparent page background: only what the overlay draws is visible.
					ComPtr<ICoreWebView2Controller2> c2;
					if (SUCCEEDED(g_ctrl.As(&c2))) c2->put_DefaultBackgroundColor({ 0, 0, 0, 0 });
					g_comp->put_RootVisualTarget(g_visual.Get());
					g_dcomp->Commit();
					ComPtr<ICoreWebView2Settings> s; g_view->get_Settings(&s);
					s->put_AreDefaultContextMenusEnabled(FALSE); s->put_IsStatusBarEnabled(FALSE); s->put_IsZoomControlEnabled(FALSE);
					EventRegistrationToken tok;
					g_view->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
						[](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* a) -> HRESULT {
							BOOL ok = FALSE; a->get_IsSuccess(&ok);
							Log("page %s", ok ? "loaded" : "failed to load (is the overlay server running?)");
							if (!ok && g_selftest.empty()) SetTimer(g_hwnd, 3, 3000, [](HWND h, UINT, UINT_PTR id, DWORD) { KillTimer(h, id); g_view->Navigate(g_url.c_str()); });
							if (!g_selftest.empty()) SetTimer(g_hwnd, 2, 3000, nullptr);
							return S_OK;
						}).Get(), &tok);
					Resize();
					g_view->Navigate(g_url.c_str());
					return S_OK;
				}).Get());
		}).Get());
}

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int) {
	int argc; wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
	for (int i = 1; i < argc; i++) {
		if (!wcscmp(argv[i], L"--url") && i + 1 < argc) g_url = argv[++i];
		else if (!wcscmp(argv[i], L"--selftest") && i + 1 < argc) g_selftest = argv[++i];
		else if (!wcscmp(argv[i], L"--probe") && i + 1 < argc) { g_selftest = argv[++i]; g_probe = true; }
	}
	if (AttachConsole(ATTACH_PARENT_PROCESS)) { FILE* f; freopen_s(&f, "CONOUT$", "w", stderr); }
	SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
	CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

	WNDCLASSW wc{}; wc.lpfnWndProc = WndProc; wc.hInstance = inst; wc.lpszClassName = L"TDObserverOverlay"; wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
	RegisterClassW(&wc);
	DWORD ex = WS_EX_NOREDIRECTIONBITMAP | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
	if (g_selftest.empty() || g_probe) ex |= WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT;     // click-through
	// Self-test: a 1920x1080 window far off-screen, never shown on the desktop.
	int x = g_selftest.empty() ? 0 : -30000, y = g_selftest.empty() ? 0 : -30000;
	g_hwnd = CreateWindowExW(ex, wc.lpszClassName, L"TD Observer Overlay", WS_POPUP, x, y, 1920, 1080, nullptr, nullptr, inst, nullptr);
	if (ex & WS_EX_LAYERED) SetLayeredWindowAttributes(g_hwnd, 0, 255, LWA_ALPHA);
	if (!g_selftest.empty()) ShowWindow(g_hwnd, SW_SHOWNOACTIVATE);

	HRESULT hr = DCompositionCreateDevice(nullptr, IID_PPV_ARGS(&g_dcomp));
	if (SUCCEEDED(hr)) hr = g_dcomp->CreateTargetForHwnd(g_hwnd, TRUE, &g_target);
	if (SUCCEEDED(hr)) hr = g_dcomp->CreateVisual(&g_visual);
	if (SUCCEEDED(hr)) hr = g_target->SetRoot(g_visual.Get());
	if (FAILED(hr)) { Log("DirectComposition failed: 0x%08lx", hr); return 5; }
	if (FAILED(StartWebView())) return 4;

	SetTimer(g_hwnd, 1, 250, nullptr);
	if (!g_selftest.empty()) SetTimer(g_hwnd, 9, 30000, [](HWND, UINT, UINT_PTR, DWORD) { Log("selftest timed out"); PostQuitMessage(6); });
	MSG msg;
	while (GetMessageW(&msg, nullptr, 0, 0)) { TranslateMessage(&msg); DispatchMessageW(&msg); }
	return (int)msg.wParam;
}



