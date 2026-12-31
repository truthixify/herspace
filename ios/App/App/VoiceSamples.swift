import AVFAudio
import Foundation
import os

final class VoiceSamples {
    static let rate = 16_000
    static let maximumFrames = rate * 120
    enum Failure: Error { case format, interrupted, invalidPart }
    struct Update {
        let level: Double
        let full: Bool
    }

    private let lock = NSLock()
    private let converter: AVAudioConverter
    private let output: AVAudioPCMBuffer
    private var bytes = Data()
    private var offset = 0
    private var open = true

    init(_ input: AVAudioFormat) throws {
        guard input.sampleRate.isFinite, input.sampleRate > 0, input.channelCount > 0,
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(Self.rate),
                                         channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: input, to: format),
              let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 16_384)
        else { throw Failure.format }
        self.converter = converter
        self.output = output
        bytes.reserveCapacity(Self.maximumFrames * 2)
    }

    private func convert(_ input: AVAudioPCMBuffer?) throws -> Update {
        let pending = OSAllocatedUnfairLock(uncheckedState: input)
        output.frameLength = 0
        var error: NSError?
        let result = converter.convert(to: output, error: &error) { _, state in
            if let frames = pending.withLockUnchecked({ value in
                defer { value = nil }
                return value
            }) {
                state.pointee = .haveData
                return frames
            }
            state.pointee = input == nil ? .endOfStream : .noDataNow
            return nil
        }
        guard error == nil, result != .error, let samples = output.int16ChannelData?[0] else {
            throw Failure.format
        }
        let count = min(Int(output.frameLength), Self.maximumFrames - bytes.count / 2)
        var peak = 0
        for index in 0..<count { peak = max(peak, abs(Int(samples[index]))) }
        let raw = UnsafeRawBufferPointer(start: samples, count: count * 2)
        bytes.append(contentsOf: raw)
        samples.update(repeating: 0, count: Int(output.frameLength))
        return Update(level: sqrt(Double(peak) / 32768), full: bytes.count == 2 * Self.maximumFrames)
    }

    func append(_ input: AVAudioPCMBuffer) throws -> Update {
        try lock.withLock {
            guard open, bytes.count < Self.maximumFrames * 2 else { throw Failure.interrupted }
            guard input.format == converter.inputFormat,
                  Double(input.frameLength) <= input.format.sampleRate else { throw Failure.format }
            return try convert(input)
        }
    }

    func finish() throws -> Int {
        try lock.withLock {
            guard open else { throw Failure.interrupted }
            open = false
            if bytes.count < Self.maximumFrames * 2 { _ = try convert(nil) }
            converter.reset()
            guard !bytes.isEmpty else { throw Failure.interrupted }
            return bytes.count / 2
        }
    }

    func next(_ start: Int) throws -> (String, Bool) {
        try lock.withLock {
            guard !open, offset == start, start < bytes.count else { throw Failure.invalidPart }
            let end = min(start + 96 * 1024, bytes.count)
            let data = bytes[start..<end].base64EncodedString()
            bytes.resetBytes(in: start..<end)
            offset = end
            return (data, end == bytes.count)
        }
    }

    func discard() {
        lock.withLock {
            open = false
            converter.reset()
            bytes.resetBytes(in: 0..<bytes.count)
            bytes.removeAll()
            output.int16ChannelData?[0].update(repeating: 0, count: Int(output.frameCapacity))
        }
    }
}
