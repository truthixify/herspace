import AVFAudio
import Foundation

final class VoiceCapture {
    let id: String
    private let session = AVAudioSession.sharedInstance()
    private let engine = AVAudioEngine()
    private var samples: VoiceSamples?
    private var previous: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
    private var frames: Int?
    private var deadline: DispatchWorkItem?
    private var lastLevel = ContinuousClock.now
    private(set) var limited = false
    var update: ((Double, Bool) -> Void)?
    var interrupted: (() -> Void)?

    init(id: String) { self.id = id }

    func start() throws {
        guard samples == nil, !session.currentRoute.inputs.isEmpty || session.isInputAvailable else {
            throw VoiceSamples.Failure.interrupted
        }
        previous = (session.category, session.mode, session.categoryOptions)
        do {
            try session.setCategory(.record, mode: .measurement, options: .allowBluetoothHFP)
            try session.setActive(true)
            let node = engine.inputNode
            let format = node.outputFormat(forBus: 0)
            let input = try VoiceSamples(format)
            samples = input
            node.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
                let event = try? input.append(buffer)
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.frames == nil, self.samples != nil else { return }
                    guard let event else { self.interrupted?(); return }
                    if event.full { self.limit() }
                    else if self.lastLevel.duration(to: .now) >= .milliseconds(80) {
                        self.lastLevel = .now
                        self.update?(event.level, false)
                    }
                }
            }
            engine.prepare()
            try engine.start()
            let stop = DispatchWorkItem { [weak self] in self?.limit() }
            deadline = stop
            DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(120), execute: stop)
        } catch {
            discard()
            throw error
        }
    }

    private func releaseInput() {
        guard let previous else { return }
        self.previous = nil
        deadline?.cancel()
        deadline = nil
        if samples != nil { engine.inputNode.removeTap(onBus: 0) }
        engine.stop()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        try? session.setCategory(previous.0, mode: previous.1, options: previous.2)
    }

    private func limit() {
        guard frames == nil, samples != nil else { return }
        limited = true
        do {
            _ = try finish()
            update?(0, true)
        } catch {
            interrupted?()
        }
    }

    func finish() throws -> Int {
        guard let samples else { throw VoiceSamples.Failure.interrupted }
        if let frames { return frames }
        releaseInput()
        let count = try samples.finish()
        frames = count
        let expire = DispatchWorkItem { [weak self] in self?.interrupted?() }
        deadline = expire
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(8), execute: expire)
        return count
    }

    func next(_ offset: Int) throws -> (String, Bool) {
        guard frames != nil, let samples else { throw VoiceSamples.Failure.interrupted }
        return try samples.next(offset)
    }

    func discard() {
        releaseInput()
        deadline?.cancel()
        deadline = nil
        samples?.discard()
        samples = nil
        update = nil
        interrupted = nil
    }

    deinit { discard() }
}
