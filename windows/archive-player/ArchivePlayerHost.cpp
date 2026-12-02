#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shlobj.h>
#include <psapi.h>
#include <vlc/vlc.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <memory>
#include <limits>
#include <random>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;
constexpr UINT PlaybackDone = WM_APP + 1;

long long Milliseconds(Clock::duration elapsed) {
    return std::chrono::duration_cast<std::chrono::milliseconds>(elapsed).count();
}

uint64_t ProcessCpuTicks() {
    FILETIME created{}, exited{}, kernel{}, user{};
    if (!GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user)) return 0;
    auto ticks = [](FILETIME time) { return (uint64_t{time.dwHighDateTime} << 32) | time.dwLowDateTime; };
    return ticks(kernel) + ticks(user);
}

template<class Function>
Function Load(HMODULE module, const char* name) {
#pragma warning(suppress: 4191) // Windows returns FARPROC for every exported signature.
    auto entry = reinterpret_cast<Function>(GetProcAddress(module, name));
    if (!entry) throw std::runtime_error("Missing LibVLC 3 export");
    return entry;
}

struct Module {
    HMODULE handle{};

    Module() {
        PWSTR directory = nullptr;
        if (FAILED(SHGetKnownFolderPath(FOLDERID_ProgramFiles, 0, nullptr, &directory)))
            throw std::runtime_error("Program Files is unavailable");
        std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> knownFolder(directory, CoTaskMemFree);
        const auto root = std::filesystem::path(knownFolder.get()) / L"VideoLAN" / L"VLC";
        if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_USER_DIRS))
            throw std::runtime_error("Could not restrict DLL search");
        // LibVLC discovers its own plugin tree. Discard any inherited override.
        SetEnvironmentVariableW(L"VLC_PLUGIN_PATH", nullptr);
        _wputenv_s(L"VLC_PLUGIN_PATH", L"");
        handle = LoadLibraryExW((root / L"libvlc.dll").c_str(), nullptr,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!handle) throw std::runtime_error("The installed x64 VideoLAN runtime could not be loaded");
    }

    ~Module() { FreeLibrary(handle); }
    Module(const Module&) = delete;
    Module& operator=(const Module&) = delete;
};

struct Vlc {
    Module module;
#define VLC_ENTRY(name) decltype(&libvlc_##name) name = Load<decltype(&libvlc_##name)>(module.handle, "libvlc_" #name)
    VLC_ENTRY(get_version);
    decltype(&libvlc_new) create = Load<decltype(&libvlc_new)>(module.handle, "libvlc_new");
    VLC_ENTRY(release);
    VLC_ENTRY(media_new_path);
    VLC_ENTRY(media_new_callbacks);
    VLC_ENTRY(media_add_option);
    VLC_ENTRY(media_release);
    VLC_ENTRY(media_get_stats);
    VLC_ENTRY(media_player_new_from_media);
    VLC_ENTRY(media_player_release);
    VLC_ENTRY(media_player_set_hwnd);
    VLC_ENTRY(media_player_play);
    VLC_ENTRY(media_player_stop);
    VLC_ENTRY(media_player_set_pause);
    VLC_ENTRY(media_player_get_state);
    VLC_ENTRY(media_player_get_time);
    VLC_ENTRY(media_player_get_length);
    VLC_ENTRY(media_player_set_time);
    VLC_ENTRY(media_player_is_seekable);
    VLC_ENTRY(video_set_key_input);
    VLC_ENTRY(video_set_mouse_input);
    VLC_ENTRY(audio_set_mute);
#undef VLC_ENTRY
};

struct Config {
    std::filesystem::path file;
    const char* streamDemux{};
    bool software{}, mute{}, stress{}, directsound{};
    int probeMs{}, cycles{1};
};

// Anonymous stdin pipe owned by the laboratory launcher. Never wait in
// ReadFile for new bytes: Stop joins the libVLC input thread.
struct StreamInput {
    HANDLE pipe = GetStdHandle(STD_INPUT_HANDLE);
    std::atomic<bool> cancelled{}, opened{};
    static int Open(void* opaque, void** data, uint64_t* size) {
        auto* input = static_cast<StreamInput*>(opaque);
        if (GetFileType(input->pipe) != FILE_TYPE_PIPE || input->opened.exchange(true)) return -1;
        *data = input;
        *size = std::numeric_limits<uint64_t>::max();
        return 0;
    }
    static SSIZE_T Read(void* data, unsigned char* buffer, size_t length) {
        const auto& input = *static_cast<StreamInput*>(data);
        while (!input.cancelled) {
            DWORD available = 0;
            if (!PeekNamedPipe(input.pipe, nullptr, 0, nullptr, &available, nullptr))
                return GetLastError() == ERROR_BROKEN_PIPE ? 0 : -1;
            if (available || !length) {
                DWORD count = 0;
                if (ReadFile(input.pipe, buffer, static_cast<DWORD>(std::min<size_t>(available, length)), &count, nullptr))
                    return count;
                return GetLastError() == ERROR_BROKEN_PIPE ? 0 : -1;
            }
            std::this_thread::sleep_for(5ms);
        }
        return -1;
    }
};

struct WindowState {
    std::atomic<bool> close{}, togglePause{}, toggleMute{};
    std::atomic<int> seekSeconds{};
    WINDOWPLACEMENT placement{sizeof(WINDOWPLACEMENT)};
    DWORD style{};
};

void ToggleFullscreen(HWND hwnd, WindowState& state) {
    if (state.style) {
        SetWindowLongPtrW(hwnd, GWL_STYLE, state.style);
        SetWindowPlacement(hwnd, &state.placement);
        state.style = 0;
        SetWindowPos(hwnd, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);
        return;
    }
    MONITORINFO screen{sizeof(MONITORINFO)};
    if (!GetWindowPlacement(hwnd, &state.placement) ||
        !GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &screen)) return;
    state.style = static_cast<DWORD>(GetWindowLongPtrW(hwnd, GWL_STYLE));
    SetWindowLongPtrW(hwnd, GWL_STYLE, static_cast<LONG_PTR>(state.style & ~WS_OVERLAPPEDWINDOW));
    const auto& area = screen.rcMonitor;
    SetWindowPos(hwnd, HWND_TOP, area.left, area.top, area.right - area.left, area.bottom - area.top, SWP_FRAMECHANGED);
}

LRESULT CALLBACK WindowProc(HWND hwnd, UINT msg, WPARAM word, LPARAM parameter) {
    if (msg == WM_NCCREATE) {
        auto* create = reinterpret_cast<CREATESTRUCTW*>(parameter);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
    }
    auto* state = reinterpret_cast<WindowState*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (msg == PlaybackDone) { DestroyWindow(hwnd); return 0; }
    if (msg == WM_DESTROY) { PostQuitMessage(0); return 0; }
    if (state && msg == WM_CLOSE) {
        state->close = true;
        return 0; // The playback thread still owns VLC's use of this HWND.
    }
    if (state && msg == WM_KEYDOWN) {
        switch (word) {
            case VK_SPACE: state->togglePause = true; return 0;
            case 'M': state->toggleMute = true; return 0;
            case VK_LEFT: state->seekSeconds.fetch_sub(5); return 0;
            case VK_RIGHT: state->seekSeconds.fetch_add(5); return 0;
            case VK_F11: ToggleFullscreen(hwnd, *state); return 0;
            case VK_ESCAPE: state->close = true; return 0;
        }
    }
    return DefWindowProcW(hwnd, msg, word, parameter);
}

struct Player {
    Vlc& vlc;
    StreamInput& input;
    std::unique_ptr<libvlc_media_player_t, decltype(&libvlc_media_player_release)> handle;
    bool started{};

    Player(Vlc& api, libvlc_media_t* media, StreamInput& stream) :
        vlc(api), input(stream), handle(vlc.media_player_new_from_media(media), vlc.media_player_release) {
        if (!handle) throw std::runtime_error("LibVLC player creation failed");
    }

    ~Player() {
        input.cancelled = true;
        if (started) vlc.media_player_stop(handle.get());
    }
    Player(const Player&) = delete;
    Player& operator=(const Player&) = delete;
};

struct Probe {
    libvlc_media_stats_t stats{};
    long long first{-1}, last{-1}, maxGap{}, elapsed{}, clock{-1}, closeMs{};
    libvlc_state_t state{libvlc_NothingSpecial};
    int seeks{};
    bool statsAvailable{};

    void Observe(Vlc& vlc, libvlc_media_player_t* player, libvlc_media_t* media, long long now) {
        elapsed = now;
        state = vlc.media_player_get_state(player);
        clock = vlc.media_player_get_time(player);
        libvlc_media_stats_t current{};
        if (!vlc.media_get_stats(media, &current)) return;
        statsAvailable = true;
        if (current.i_displayed_pictures > stats.i_displayed_pictures) {
            if (first < 0) first = now;
            if (last >= 0) maxGap = std::max(maxGap, now - last);
            last = now;
        }
        stats = current;
    }

    void Print(int cycle, uint64_t cpuStart) const {
        DWORD handles = 0;
        GetProcessHandleCount(GetCurrentProcess(), &handles);
        PROCESS_MEMORY_COUNTERS_EX memory{};
        GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory), sizeof(memory));
        std::printf(
            "{\"cycle\":%d,\"state\":%d,\"sampledMs\":%lld,\"engineTimeMs\":%lld,\"videosDecoded\":%d,"
            "\"picturesDisplayed\":%d,\"picturesLost\":%d,\"audioBuffersPlayed\":%d,\"audioBuffersLost\":%d,"
            "\"firstPicturePollMs\":%lld,\"maxPicturePollGapMs\":%lld,\"terminalPicturePollGapMs\":%lld,"
            "\"closeMs\":%lld,\"seeksRequested\":%d,\"statsAvailable\":%s,\"handles\":%lu,\"privateBytes\":%llu,"
            "\"workingSetBytes\":%llu,\"peakWorkingSetBytes\":%llu,\"cpuMs\":%llu}\n",
            cycle, state, elapsed, clock, stats.i_decoded_video, stats.i_displayed_pictures, stats.i_lost_pictures,
            stats.i_played_abuffers, stats.i_lost_abuffers, first, maxGap, last < 0 ? -1 : elapsed - last, closeMs,
            seeks, statsAvailable ? "true" : "false", handles, static_cast<unsigned long long>(memory.PrivateUsage),
            static_cast<unsigned long long>(memory.WorkingSetSize), static_cast<unsigned long long>(memory.PeakWorkingSetSize),
            static_cast<unsigned long long>((ProcessCpuTicks() - cpuStart) / 10000));
        std::fflush(stdout);
    }
};

void Run(const Config& config, HWND hwnd, WindowState& controls) {
    Vlc vlc;
    if (!std::string_view(vlc.get_version()).starts_with("3.0.24 "))
        throw std::runtime_error("This harness requires LibVLC 3.0.24");
    const char* options[] = {"--ignore-config", "--no-media-library", "--no-video-title-show",
        "--no-sub-autodetect-file", config.directsound ? "--aout=directsound,none" : "--aout=mmdevice,none"};
    const auto filename = config.file.u8string();
    std::mt19937 random(0x48485542u);
    for (int cycle = 1; cycle <= config.cycles && !controls.close; ++cycle) {
        Probe probe;
        const auto cpuStart = ProcessCpuTicks();
        Clock::time_point closing;
        StreamInput stream;
        {
            std::unique_ptr<libvlc_instance_t, decltype(&libvlc_release)> instance(
                vlc.create(static_cast<int>(std::size(options)), options), vlc.release);
            if (!instance) throw std::runtime_error("LibVLC instance creation failed");
            std::unique_ptr<libvlc_media_t, decltype(&libvlc_media_release)> media(
                config.streamDemux ? vlc.media_new_callbacks(instance.get(), StreamInput::Open, StreamInput::Read,
                    nullptr, nullptr, &stream) :
                    vlc.media_new_path(instance.get(), reinterpret_cast<const char*>(filename.c_str())), vlc.media_release);
            if (!media) throw std::runtime_error("LibVLC media creation failed");
            if (config.software) vlc.media_add_option(media.get(), ":avcodec-hw=none");
            if (config.streamDemux) vlc.media_add_option(media.get(), config.streamDemux);
            if (config.mute) vlc.media_add_option(media.get(), ":no-audio");
            Player ownedPlayer(vlc, media.get(), stream);
            auto* player = ownedPlayer.handle.get();
            vlc.media_player_set_hwnd(player, hwnd);
            vlc.video_set_key_input(player, 0);
            vlc.video_set_mouse_input(player, 0);
            auto started = Clock::now();
            if (vlc.media_player_play(player) != 0) throw std::runtime_error("LibVLC refused to start playback");
            ownedPlayer.started = true;
            const auto budget = config.stress && cycle % 4 == 0
                ? std::uniform_int_distribution<int>(10, 120)(random) : config.probeMs;
            bool paused = false, muted = false;
            while (!controls.close) {
                probe.Observe(vlc, player, media.get(), Milliseconds(Clock::now() - started));
                if (probe.state == libvlc_Error || probe.state == libvlc_Ended || probe.state == libvlc_Stopped ||
                    (budget && probe.elapsed >= budget)) break;
                if (controls.togglePause.exchange(false)) vlc.media_player_set_pause(player, paused = !paused);
                if (controls.toggleMute.exchange(false)) vlc.audio_set_mute(player, muted = !muted);
                const auto delta = 1000LL * controls.seekSeconds.exchange(0);
                const bool stressSeek = config.stress && cycle % 4 != 0 && probe.seeks < 2 &&
                    probe.elapsed >= (probe.seeks + 1) * budget / 3;
                if ((delta || stressSeek) && probe.clock >= 0 && vlc.media_player_is_seekable(player)) {
                    const auto length = vlc.media_player_get_length(player);
                    if (length > 0) {
                        const auto target = stressSeek ? std::uniform_int_distribution<long long>(0, length / 2)(random)
                            : std::clamp(probe.clock + delta, 0LL, length - 1);
                        vlc.media_player_set_time(player, target);
                        ++probe.seeks;
                    }
                }
                std::this_thread::sleep_for(10ms);
            }
            closing = Clock::now();
        } // Stop and release player, media and instance while the HWND keeps processing messages.
        probe.closeMs = Milliseconds(Clock::now() - closing);
        probe.Print(cycle, cpuStart);
        if (probe.state == libvlc_Error)
            throw std::runtime_error("LibVLC produced no usable playback");
    }
}

int Integer(std::wstring_view text, int min, int max) {
    if (text.empty() || text.find_first_not_of(L"0123456789") != std::wstring_view::npos)
        throw std::runtime_error("Invalid probe limit");
    const auto value = std::stol(std::wstring(text));
    if (value < min || value > max) throw std::runtime_error("Probe limit out of range");
    return static_cast<int>(value);
}

Config Parse(int argc, wchar_t** argv) {
    if (argc < 2) throw std::runtime_error("Usage: ArchivePlayerHost <local media file> [--software] [--mute] "
        "[--probe-ms MS] [--cycles COUNT] [--stress] [--directsound]. Use --stdin-mp4 or --stdin-mkv for a bounded pipe probe.");
    Config config;
    const std::wstring_view input = argv[1];
    if (input == L"--stdin-mp4") config.streamDemux = ":demux=mp4";
    else if (input == L"--stdin-mkv") config.streamDemux = ":demux=avformat";
    else {
        config.file = std::filesystem::canonical(argv[1]);
        const auto root = config.file.root_path().native();
        auto extension = config.file.extension().native();
        for (auto& c : extension) if (c >= L'A' && c <= L'Z') c += L'a' - L'A';
        if (root.size() != 3 || GetDriveTypeW(root.c_str()) != DRIVE_FIXED ||
            !std::filesystem::is_regular_file(config.file) ||
            (extension != L".mp4" && extension != L".mkv" && extension != L".ts"))
            throw std::runtime_error("Select a local MP4, Matroska or MPEG-TS file on a fixed drive");
    }
    for (int i = 2; i < argc; ++i) {
        const std::wstring_view arg = argv[i];
        if (arg == L"--software") config.software = true;
        else if (arg == L"--mute") config.mute = true;
        else if (arg == L"--directsound") config.directsound = true;
        else if (arg == L"--stress") config.stress = true;
        else if (arg == L"--probe-ms" && i + 1 < argc) config.probeMs = Integer(argv[++i], 100, 14400000);
        else if (arg == L"--cycles" && i + 1 < argc) config.cycles = Integer(argv[++i], 1, 200);
        else throw std::runtime_error("Invalid player options");
    }
    if ((!config.probeMs && config.cycles != 1) ||
        (config.cycles > 1 && static_cast<long long>(config.probeMs) * config.cycles > 900000) ||
        (config.stress && (config.probeMs < 600 || config.cycles < 2)) ||
        (config.streamDemux && (!config.probeMs || config.cycles != 1)))
        throw std::runtime_error("Stress mode requires bounded repeated probes");
    return config;
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    try {
        const auto config = Parse(argc, argv);
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        const auto module = GetModuleHandleW(nullptr);
        WNDCLASSW window{};
        window.hInstance = module;
        window.lpszClassName = L"HomeHub.ArchivePlayerLab";
        window.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
        window.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        window.lpfnWndProc = WindowProc;
        if (!RegisterClassW(&window)) throw std::runtime_error("Could not register playback window");
        WindowState controls;
        HWND hwnd = CreateWindowExW(0, window.lpszClassName, L"HomeHub | Archive Player Lab",
            WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT, 960, 570,
            nullptr, nullptr, module, &controls);
        if (!hwnd) throw std::runtime_error("Could not create playback window");
        ShowWindow(hwnd, SW_SHOWNORMAL);
        int exit = 0;
        std::thread playback([&] {
            try { Run(config, hwnd, controls); }
            catch (...) {
                try { throw; }
                catch (const std::runtime_error& e) { std::fprintf(stderr, "%s\n", e.what()); }
                catch (...) { std::fprintf(stderr, "Playback failed\n"); }
                exit = 1;
            }
            PostMessageW(hwnd, PlaybackDone, 0, 0);
        });
        MSG message{};
        while (GetMessageW(&message, nullptr, 0, 0) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        controls.close = true;
        playback.join();
        return exit;
    } catch (...) {
        // Filesystem exception strings can include private media paths.
        try { throw; }
        catch (const std::filesystem::filesystem_error&) { std::fprintf(stderr, "Media file is unavailable\n"); }
        catch (const std::exception& e) { std::fprintf(stderr, "%s\n", e.what()); }
        return 2;
    }
}
