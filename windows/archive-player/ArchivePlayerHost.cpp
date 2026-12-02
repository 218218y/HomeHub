#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shlobj.h>
#include <psapi.h>
#include <softpub.h>
#include <wintrust.h>
#include <vlc/vlc.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <filesystem>
#include <memory>
#include <mutex>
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

void VerifyVideoLAN(const std::filesystem::path& file) {
    WINTRUST_FILE_INFO subject{};
    subject.cbStruct = sizeof(subject);
    subject.pcwszFilePath = file.c_str();
    WINTRUST_DATA trust{};
    trust.cbStruct = sizeof(trust);
    trust.dwUIChoice = WTD_UI_NONE;
    trust.fdwRevocationChecks = WTD_REVOKE_NONE;
    trust.dwUnionChoice = WTD_CHOICE_FILE;
    trust.pFile = &subject;
    trust.dwStateAction = WTD_STATEACTION_VERIFY;
    trust.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
    GUID policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    const auto status = WinVerifyTrust(reinterpret_cast<HWND>(INVALID_HANDLE_VALUE), &policy, &trust);
    bool videoLAN = false;
    if (status == ERROR_SUCCESS) {
        auto* provider = WTHelperProvDataFromStateData(trust.hWVTStateData);
        auto* signer = provider ? WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : nullptr;
        auto* certificate = signer ? WTHelperGetProvCertFromChain(signer, 0) : nullptr;
        wchar_t name[256]{};
        videoLAN = certificate && CertGetNameStringW(certificate->pCert, CERT_NAME_SIMPLE_DISPLAY_TYPE,
            0, nullptr, name, static_cast<DWORD>(std::size(name))) > 1 && std::wstring_view(name) == L"VideoLAN";
    }
    trust.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust(reinterpret_cast<HWND>(INVALID_HANDLE_VALUE), &policy, &trust);
    if (!videoLAN) throw std::runtime_error("The installed VLC runtime failed VideoLAN signature verification");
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
        const auto plugins = std::filesystem::symlink_status(root / L"plugins");
        if (!std::filesystem::is_directory(plugins)) throw std::runtime_error("The installed VLC plugins are unavailable");
        const auto library = root / L"libvlc.dll";
        VerifyVideoLAN(library);
        VerifyVideoLAN(root / L"libvlccore.dll");
        handle = LoadLibraryExW(library.c_str(), nullptr,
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
    VLC_ENTRY(media_new_location);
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
    const char* demux{};
    std::string loopback;
    bool pipe{}, callbackFile{}, buffered{}, watchParent{}, continueLoopback{};
    bool software{}, mute{}, stress{}, directsound{};
    int probeMs{}, cycles{1};
};

// ReadFile must never block waiting for the parent after cancellation.
SSIZE_T ReadPipe(HANDLE handle, const std::atomic<bool>& cancelled, unsigned char* buffer, size_t count) {
    while (!cancelled) {
        DWORD available = 0;
        if (!PeekNamedPipe(handle, nullptr, 0, nullptr, &available, nullptr))
            return GetLastError() == ERROR_BROKEN_PIPE ? 0 : -1;
        if (available) {
            DWORD bytes = 0;
            if (ReadFile(handle, buffer, static_cast<DWORD>(std::min<size_t>(available, count)), &bytes, nullptr)) return bytes;
            return GetLastError() == ERROR_BROKEN_PIPE ? 0 : -1;
        }
        std::this_thread::sleep_for(5ms);
    }
    return -1;
}

// A bounded read-through buffer can seek backward inside an input whose
// producer is still running. End of the current prefix is never EOF.
struct BufferedPipe {
    static constexpr size_t limit = 64 * 1024 * 1024;
    std::mutex lock;
    std::condition_variable ready;
    std::vector<unsigned char> content;
    bool eof{}, failed{};
    std::jthread producer;

    void Start(HANDLE handle, const std::atomic<bool>& cancelled) {
        producer = std::jthread([this, handle, &cancelled] {
            unsigned char segment[32768];
            for (;;) {
                auto size = ReadPipe(handle, cancelled, segment, sizeof(segment));
                std::unique_lock guard(lock);
                if (size <= 0 || static_cast<size_t>(size) > limit - content.size()) {
                    eof = size == 0;
                    failed = !eof;
                    ready.notify_all();
                    return;
                }
                try {
                    const size_t end = content.size() + static_cast<size_t>(size);
                    if (end > content.capacity())
                        content.reserve(std::min(limit, std::max(end, content.capacity() * 2)));
                    content.insert(content.end(), segment, segment + size);
                }
                catch (const std::bad_alloc&) { failed = true; ready.notify_all(); return; }
                ready.notify_all();
            }
        });
    }

    SSIZE_T Read(uint64_t offset, unsigned char* buffer, size_t count, const std::atomic<bool>& cancelled) {
        std::unique_lock guard(lock);
        ready.wait(guard, [&] { return cancelled || failed || eof || offset < content.size(); });
        if (cancelled || failed) return -1;
        if (offset >= content.size()) return 0;
        const size_t available = std::min(count, content.size() - static_cast<size_t>(offset));
        std::copy_n(content.data() + offset, available, buffer);
        return static_cast<SSIZE_T>(available);
    }

    bool HasOffset(uint64_t offset) {
        std::lock_guard guard(lock);
        return offset <= content.size() && !failed;
    }
};

struct StreamInput {
    const std::filesystem::path* file{};
    HANDLE handle = GetStdHandle(STD_INPUT_HANDLE);
    std::atomic<bool> cancelled{};
    std::mutex mutex;
    std::unique_ptr<BufferedPipe> buffered;
    unsigned opens{}, closes{}, reads{}, eof{}, errors{}, seeks{};
    uint64_t bytes{}, requested{}, length{}, position{}, highestOffset{}, contiguousOffset{};
    long long waitMs{};

    void Cancel() {
        cancelled = true;
        if (buffered) { std::lock_guard guard(buffered->lock); buffered->ready.notify_all(); }
    }

    ~StreamInput() { Cancel(); }

    static int Open(void* opaque, void** data, uint64_t* size) {
        auto* input = static_cast<StreamInput*>(opaque);
        std::lock_guard guard(input->mutex);
        // libVLC can call open again for an input item. An anonymous stream
        // is single-consumer. A local file can reopen after close.
        if (input->opens != input->closes || (!input->file && input->opens)) return -1;
        if (input->file) {
            input->handle = CreateFileW(input->file->c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
            if (input->handle == INVALID_HANDLE_VALUE) return -1;
            LARGE_INTEGER sizeOnDisk{};
            if (!GetFileSizeEx(input->handle, &sizeOnDisk) || sizeOnDisk.QuadPart <= 0) {
                CloseHandle(input->handle);
                return -1;
            }
            input->length = static_cast<uint64_t>(sizeOnDisk.QuadPart);
        } else if (GetFileType(input->handle) != FILE_TYPE_PIPE) return -1;
        ++input->opens;
        input->position = 0;
        *data = input;
        *size = input->file ? input->length : std::numeric_limits<uint64_t>::max();
        return 0;
    }

    static int Seek(void* data, uint64_t offset) {
        auto& input = *static_cast<StreamInput*>(data);
        std::lock_guard guard(input.mutex);
        if (input.cancelled) return -1;
        if (input.file) {
            if (offset > input.length) return -1;
            LARGE_INTEGER distance{};
            distance.QuadPart = static_cast<LONGLONG>(offset);
            if (!SetFilePointerEx(input.handle, distance, nullptr, FILE_BEGIN)) return -1;
        } else if (!input.buffered || !input.buffered->HasOffset(offset)) return -1;
        ++input.seeks;
        input.position = offset;
        return 0;
    }

    static void Close(void* data) {
        auto& input = *static_cast<StreamInput*>(data);
        std::lock_guard guard(input.mutex);
        if (input.file) CloseHandle(input.handle);
        ++input.closes;
    }

    static SSIZE_T Read(void* data, unsigned char* buffer, size_t count) {
        auto& input = *static_cast<StreamInput*>(data);
        std::lock_guard guard(input.mutex);
        ++input.reads;
        input.requested += count;
        const auto started = Clock::now();
        const auto result = input.read(buffer, count);
        input.waitMs += Milliseconds(Clock::now() - started);
        if (result > 0) {
            input.bytes += result;
            if (input.position <= input.contiguousOffset)
                input.contiguousOffset = std::max(input.contiguousOffset, input.position + result);
            input.position += result;
            input.highestOffset = std::max(input.highestOffset, input.position);
        } else if (result == 0 && count) ++input.eof;
        else if (result < 0 && !input.cancelled) ++input.errors;
        return result;
    }

    SSIZE_T read(unsigned char* buffer, size_t count) const {
        if (!count) return 0;
        if (file && !cancelled) {
            DWORD readBytes = 0;
            if (!ReadFile(handle, buffer, static_cast<DWORD>(std::min<size_t>(count, 1u << 20)), &readBytes, nullptr))
                return -1;
            return readBytes;
        }
        return buffered ? buffered->Read(position, buffer, count, cancelled) : ReadPipe(handle, cancelled, buffer, count);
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

    void Close() {
        if (!handle) return;
        input.Cancel();
        if (started) vlc.media_player_stop(handle.get());
        handle.reset();
    }

    ~Player() { Close(); }
    Player(const Player&) = delete;
    Player& operator=(const Player&) = delete;
};

struct Probe {
    libvlc_media_stats_t stats{}, finalStats{};
    long long first{-1}, last{-1}, maxGap{}, elapsed{}, clock{-1}, lastPictureClock{-1}, length{-1}, closeMs{};
    const char* endedBy = "interrupted";
    libvlc_state_t state{libvlc_NothingSpecial};
    int seeks{};
    bool statsAvailable{}, finalStatsAvailable{};

    void Observe(Vlc& vlc, libvlc_media_player_t* player, libvlc_media_t* media, long long now) {
        elapsed = now;
        state = vlc.media_player_get_state(player);
        clock = vlc.media_player_get_time(player);
        length = vlc.media_player_get_length(player);
        libvlc_media_stats_t current{};
        if (!vlc.media_get_stats(media, &current)) return;
        statsAvailable = true;
        if (current.i_displayed_pictures > stats.i_displayed_pictures) {
            if (first < 0) first = now;
            if (last >= 0) maxGap = std::max(maxGap, now - last);
            last = now;
            lastPictureClock = clock;
        }
        stats = current;
    }

    void Print(int cycle, uint64_t cpuStart, const StreamInput& input) const {
        const auto& counts = finalStatsAvailable ? finalStats : stats;
        DWORD handles = 0;
        GetProcessHandleCount(GetCurrentProcess(), &handles);
        PROCESS_MEMORY_COUNTERS_EX memory{};
        GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory), sizeof(memory));
        std::printf(
            "{\"cycle\":%d,\"state\":%d,\"sampledMs\":%lld,\"engineTimeMs\":%lld,\"videosDecoded\":%d,\"finalStatsAvailable\":%s,\"picturesAtLastPoll\":%d,"
            "\"picturesDisplayed\":%d,\"picturesLost\":%d,\"audioBuffersPlayed\":%d,\"audioBuffersLost\":%d,"
            "\"firstPicturePollMs\":%lld,\"maxPicturePollGapMs\":%lld,\"terminalPicturePollGapMs\":%lld,"
            "\"closeMs\":%lld,\"seeksRequested\":%d,\"statsAvailable\":%s,\"handles\":%lu,\"privateBytes\":%llu,"
            "\"workingSetBytes\":%llu,\"peakWorkingSetBytes\":%llu,\"cpuMs\":%llu,"
            "\"endedBy\":\"%s\",\"engineLengthMs\":%lld,\"engineClockAtLastPicturePollMs\":%lld,"
            "\"vlcDemuxBytes\":%d,\"input\":{\"open\":%u,\"close\":%u,\"read\":%u,\"eof\":%u,"
            "\"errors\":%u,\"seeks\":%u,\"bytes\":%llu,\"requested\":%llu,\"highestOffset\":%llu,"
            "\"contiguousOffset\":%llu,\"readWallMs\":%lld}}\n",
            cycle, state, elapsed, clock, counts.i_decoded_video, finalStatsAvailable ? "true" : "false", stats.i_displayed_pictures,
            counts.i_displayed_pictures, counts.i_lost_pictures, counts.i_played_abuffers, counts.i_lost_abuffers,
            first, maxGap, last < 0 ? -1 : elapsed - last, closeMs,
            seeks, statsAvailable ? "true" : "false", handles, static_cast<unsigned long long>(memory.PrivateUsage),
            static_cast<unsigned long long>(memory.WorkingSetSize), static_cast<unsigned long long>(memory.PeakWorkingSetSize),
            static_cast<unsigned long long>((ProcessCpuTicks() - cpuStart) / 10000),
            endedBy, length, lastPictureClock, counts.i_demux_read_bytes, input.opens, input.closes, input.reads,
            input.eof, input.errors, input.seeks, static_cast<unsigned long long>(input.bytes),
            static_cast<unsigned long long>(input.requested), static_cast<unsigned long long>(input.highestOffset),
            static_cast<unsigned long long>(input.contiguousOffset), input.waitMs);
        std::fflush(stdout);
    }
};

int Integer(std::wstring_view text, int min, int max);

std::string LoopbackAddress(std::wstring_view url) {
    constexpr std::wstring_view prefix = L"http://127.0.0.1:";
    if (!url.starts_with(prefix)) throw std::runtime_error("Archive loopback address is missing or invalid");
    const size_t slash = url.find(L'/', prefix.size());
    if (slash == url.npos || url.size() - slash != 33 ||
        url.substr(slash + 1).find_first_not_of(L"0123456789abcdef") != url.npos)
        throw std::runtime_error("Archive loopback route is invalid");
    Integer(url.substr(prefix.size(), slash - prefix.size()), 1024, 65535);
    std::string address;
    address.reserve(url.size());
    for (const wchar_t character : url) address.push_back(static_cast<char>(character));
    return address;
}

// An inherited, private pipe carries at most one bounded IPv4 loopback URL
// between generations. EOF closes the window. The UI can cancel while idle.
std::string NextLoopback(HANDLE parent, const std::atomic<bool>& cancelled) {
    std::wstring next;
    unsigned char ch;
    while (next.size() < 80) {
        const auto count = ReadPipe(parent, cancelled, &ch, 1);
        if (count <= 0) return {};
        if (ch == '\n') return LoopbackAddress(next);
        next.push_back(static_cast<wchar_t>(ch));
    }
    throw std::runtime_error("Invalid archive continuation message");
}

void Run(Config config, HWND hwnd, WindowState& controls) {
    Vlc vlc;
    if (!std::string_view(vlc.get_version()).starts_with("3.0.24 "))
        throw std::runtime_error("This harness requires LibVLC 3.0.24");
    const char* options[] = {"--ignore-config", "--no-media-library", "--no-video-title-show",
        "--no-sub-autodetect-file", config.directsound ? "--aout=directsound,none" : "--aout=mmdevice,none"};
    const auto filename = config.file.u8string();
    std::mt19937 random(0x48485542u);
    const int cycles = config.continueLoopback ? 16 : config.cycles;
    for (int cycle = 1; cycle <= cycles && !controls.close; ++cycle) {
        Probe probe;
        const auto cpuStart = ProcessCpuTicks();
        Clock::time_point closing;
        StreamInput stream;
        const auto parent = GetStdHandle(STD_INPUT_HANDLE);
        if (config.watchParent && GetFileType(parent) != FILE_TYPE_PIPE)
            throw std::runtime_error("The native archive parent did not provide its lifecycle pipe");
        if (config.callbackFile) stream.file = &config.file;
        if (config.buffered) {
            stream.buffered = std::make_unique<BufferedPipe>();
            stream.buffered->Start(stream.handle, stream.cancelled);
        }
        {
            std::unique_ptr<libvlc_instance_t, decltype(&libvlc_release)> instance(
                vlc.create(static_cast<int>(std::size(options)), options), vlc.release);
            if (!instance) throw std::runtime_error("LibVLC instance creation failed");
            libvlc_media_t* created = nullptr;
            if (config.pipe || config.callbackFile) {
                created = vlc.media_new_callbacks(instance.get(), StreamInput::Open, StreamInput::Read,
                    config.callbackFile || config.buffered ? StreamInput::Seek : nullptr, StreamInput::Close, &stream);
            } else if (!config.loopback.empty()) {
                created = vlc.media_new_location(instance.get(), config.loopback.c_str());
            } else created = vlc.media_new_path(instance.get(), reinterpret_cast<const char*>(filename.c_str()));
            std::unique_ptr<libvlc_media_t, decltype(&libvlc_media_release)> media(created, vlc.media_release);
            if (!media) throw std::runtime_error("LibVLC media creation failed");
            if (config.software) vlc.media_add_option(media.get(), ":avcodec-hw=none");
            if (config.demux) vlc.media_add_option(media.get(), config.demux);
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
                if (config.watchParent && !PeekNamedPipe(parent, nullptr, 0, nullptr, nullptr, nullptr)) {
                    probe.endedBy = "parent-disconnected";
                    break;
                }
                if (probe.state == libvlc_Error || probe.state == libvlc_Ended || probe.state == libvlc_Stopped) {
                    probe.endedBy = probe.state == libvlc_Ended ? "player-ended" :
                        probe.state == libvlc_Error ? "player-error" : "player-stopped";
                    break;
                }
                if (budget && probe.elapsed >= budget) { probe.endedBy = "budget"; break; }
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
            // VLC publishes a last statistics snapshot when the input thread
            // tears down. Keep media alive through player stop and release.
            ownedPlayer.Close();
            probe.finalStatsAvailable = vlc.media_get_stats(media.get(), &probe.finalStats) != 0;
        } // Release media and instance while the HWND keeps processing messages.
        probe.closeMs = Milliseconds(Clock::now() - closing);
        probe.Print(cycle, cpuStart, stream);
        if (probe.state == libvlc_Error)
            throw std::runtime_error("LibVLC produced no usable playback");
        if (config.continueLoopback) {
            if (controls.close || probe.state != libvlc_Ended || cycle == cycles) break;
            config.loopback = NextLoopback(parent, controls.close);
            if (config.loopback.empty()) break;
        }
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
    if (input == L"--stdin-mp4" || input == L"--stdin-mkv" || input == L"--stdin-ts") {
        config.pipe = true;
        config.demux = input == L"--stdin-mp4" ? ":demux=mp4" : input == L"--stdin-ts" ? ":demux=ts" : ":demux=avformat";
    } else if (input == L"--loopback") {
        // The parent supplies a secret URL through an inherited environment
        // variable. Accept IPv4 loopback plus an opaque one-use path only.
        wchar_t address[96]{};
        auto length = GetEnvironmentVariableW(L"HOMEHUB_ARCHIVE_PROBE_URL", address, static_cast<DWORD>(std::size(address)));
        std::wstring_view url(address, length < std::size(address) ? length : 0);
        config.loopback = LoopbackAddress(url);
        SetEnvironmentVariableW(L"HOMEHUB_ARCHIVE_PROBE_URL", nullptr);
    } else {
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
        else if (arg == L"--callback-file" && !config.file.empty()) config.callbackFile = true;
        else if (arg == L"--buffered-pipe" && config.pipe) config.buffered = true;
        else if (arg == L"--watch-parent" && !config.pipe) config.watchParent = true;
        else if (arg == L"--follow-loopback" && !config.loopback.empty()) config.continueLoopback = true;
        else if (arg == L"--avformat") config.demux = ":demux=avformat";
        else if (arg == L"--mkv-demux") config.demux = ":demux=mkv";
        else if (arg == L"--stress") config.stress = true;
        else if (arg == L"--probe-ms" && i + 1 < argc) config.probeMs = Integer(argv[++i], 100, 14400000);
        else if (arg == L"--cycles" && i + 1 < argc) config.cycles = Integer(argv[++i], 1, 200);
        else throw std::runtime_error("Invalid player options");
    }
    if ((config.continueLoopback && !config.watchParent) || (!config.probeMs && config.cycles != 1) ||
        (config.cycles > 1 && static_cast<long long>(config.probeMs) * config.cycles > 900000) ||
        (config.stress && (config.probeMs < 600 || config.cycles < 2)) ||
        ((config.pipe || !config.loopback.empty()) && (!config.probeMs || config.cycles != 1)))
        throw std::runtime_error("Stress mode requires bounded repeated probes");
    return config;
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    try {
        if (argc == 2 && std::wstring_view(argv[1]) == L"--check-runtime") {
            Vlc vlc;
            return std::string_view(vlc.get_version()).starts_with("3.0.24 ") ? 0 : 1;
        }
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
