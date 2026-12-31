import AVFAudio
import Foundation

final class SpokenReply: NSObject, AVAudioPlayerDelegate {
    enum Failure: Error { case invalid, unavailable }
    let id: String
    private let length: Int
    private var bytes = Data()
    private let session = AVAudioSession.sharedInstance()
    private var previous: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
    private var player: AVAudioPlayer?
    private var deadline: DispatchWorkItem?
    private var progress: DispatchSourceTimer?
    private var closed = false
    var position: ((Int) -> Void)?
    var ended: ((Bool) -> Void)?

    init(id: String, size: Int) throws {
        guard UUID(uuidString: id) != nil, (1...4 * 1024 * 1024).contains(size) else { throw Failure.invalid }
        self.id = id
        length = size
        super.init()
        bytes.reserveCapacity(size)
    }

    private func expire(after interval: TimeInterval) {
        deadline?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.finish(false) }
        deadline = work
        DispatchQueue.main.asyncAfter(deadline: .now() + interval, execute: work)
    }

    func append(offset: Int, size: Int, data: String) throws {
        guard !closed, player == nil, size == length, bytes.count == offset, data.utf8.count <= 131072,
              var chunk = Data(base64Encoded: data), !chunk.isEmpty else { throw Failure.invalid }
        defer { chunk.resetBytes(in: 0..<chunk.count) }
        guard chunk.count <= length - offset else { throw Failure.invalid }
        bytes.append(chunk)
        expire(after: 8)
    }

    func play() throws {
        guard !closed, player == nil, bytes.count == length else { throw Failure.invalid }
        let next = try AVAudioPlayer(data: bytes, fileTypeHint: "public.mp3")
        guard next.duration.isFinite, next.duration > 0, next.duration <= 180 else { throw Failure.invalid }
        previous = (session.category, session.mode, session.categoryOptions)
        player = next
        do {
            try session.setCategory(.soloAmbient, mode: .default)
            try session.setActive(true)
            next.delegate = self
            guard next.prepareToPlay(), next.play() else { throw Failure.unavailable }
            expire(after: next.duration + 3)
            let timer = DispatchSource.makeTimerSource(queue: .main)
            timer.schedule(deadline: .now(), repeating: .milliseconds(80))
            timer.setEventHandler { [weak self] in
                guard let self, let player = self.player else { return }
                self.position?(Int(player.currentTime * 1000))
            }
            progress = timer
            timer.resume()
        } catch {
            close()
            throw error
        }
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        finish(flag)
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        finish(false)
    }

    private func finish(_ success: Bool) {
        guard !closed else { return }
        let listener = ended
        close()
        listener?(success)
    }

    func close() {
        guard !closed else { return }
        closed = true
        deadline?.cancel()
        progress?.cancel()
        player?.delegate = nil
        player?.stop()
        player = nil
        if let previous {
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            try? session.setCategory(previous.0, mode: previous.1, options: previous.2)
        }
        bytes.resetBytes(in: 0..<bytes.count)
        bytes.removeAll()
        ended = nil
        position = nil
    }

    deinit { close() }
}
