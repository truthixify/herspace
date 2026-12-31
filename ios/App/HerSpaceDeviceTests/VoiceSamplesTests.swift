import AVFAudio
import XCTest

final class VoiceSamplesTests: XCTestCase {
    private func input(_ rate: Int, channels: AVAudioChannelCount = 1) throws -> AVAudioPCMBuffer {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: channels))
        let size = AVAudioFrameCount(rate / 10)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: size))
        buffer.frameLength = size
        let samples = try XCTUnwrap(buffer.floatChannelData)
        for channel in 0..<Int(channels) {
            samples[channel].update(repeating: 0.25, count: Int(size))
            samples[channel][Int(size) / 2] = -0.5
        }
        return buffer
    }

    func testConvertAtInputRatesAndReadEachByteOnce() throws {
        for rate in [8000, 16000, 44100, 48000] {
            let buffer = try input(rate, channels: rate == 44100 ? 2 : 1)
            let turn = try VoiceSamples(buffer.format)
            var peak = 0.0
            for _ in 0..<40 {
                let result = try turn.append(buffer)
                XCTAssertFalse(result.full)
                peak = max(peak, result.level)
            }
            XCTAssertGreaterThan(peak, 0.1)
            XCTAssertThrowsError(try turn.next(0))
            let frames = try turn.finish()
            XCTAssertEqual(frames, 4 * VoiceSamples.rate)
            XCTAssertThrowsError(try turn.append(buffer))
            XCTAssertThrowsError(try turn.next(-1))
            var result = Data()
            while result.count < frames * 2 {
                let offset = result.count
                let (data, last) = try turn.next(offset)
                let part = try XCTUnwrap(Data(base64Encoded: data))
                XCTAssertGreaterThan(part.count, 0)
                XCTAssertLessThanOrEqual(part.count, 96 * 1024)
                result.append(part)
                XCTAssertEqual(last, result.count == frames * 2)
                XCTAssertThrowsError(try turn.next(offset))
            }
            XCTAssertEqual(result.count, 128000)
            XCTAssertTrue(result.contains { $0 != 0 })
            if rate == 16000 {
                XCTAssertEqual(result[0], 0)
                XCTAssertEqual(result[1], 32)
            }
            turn.discard()
            XCTAssertThrowsError(try turn.next(0))
        }
    }

    func testTwoMinuteLimitAndDiscard() throws {
        let buffer = try input(16000)
        let turn = try VoiceSamples(buffer.format)
        for count in 1...1200 { XCTAssertEqual(try turn.append(buffer).full, count == 1200) }
        XCTAssertThrowsError(try turn.append(buffer))
        XCTAssertEqual(try turn.finish(), 1920000)
        XCTAssertFalse(try turn.next(0).1)
        turn.discard()
        XCTAssertThrowsError(try turn.next(96 * 1024))
        XCTAssertThrowsError(try turn.finish())
    }

    func testInterruptAndRouteFormatChange() throws {
        let buffer = try input(48000)
        let turn = try VoiceSamples(buffer.format)
        _ = try turn.append(buffer)
        XCTAssertThrowsError(try turn.append(input(44100)))
        turn.discard()
        XCTAssertThrowsError(try turn.next(0))
        XCTAssertThrowsError(try turn.finish())
        XCTAssertThrowsError(try turn.append(buffer))
        let empty = try VoiceSamples(buffer.format)
        XCTAssertThrowsError(try empty.finish())
        XCTAssertThrowsError(try empty.next(0))
    }

    func testSpokenReplyRequiresCompleteSequentialInputAndCloses() throws {
        let id = UUID().uuidString
        XCTAssertThrowsError(try SpokenReply(id: id, size: 0))
        XCTAssertThrowsError(try SpokenReply(id: id, size: 4 * 1024 * 1024 + 1))
        let reply = try SpokenReply(id: id, size: 16)
        let portion = Data(repeating: 0, count: 8).base64EncodedString()
        XCTAssertThrowsError(try reply.append(offset: 8, size: 16, data: portion))
        try reply.append(offset: 0, size: 16, data: portion)
        XCTAssertThrowsError(try reply.play())
        XCTAssertThrowsError(try reply.append(offset: 0, size: 16, data: portion))
        XCTAssertThrowsError(try reply.append(offset: 8, size: 17, data: portion))
        reply.close()
        XCTAssertThrowsError(try reply.append(offset: 8, size: 16, data: portion))
        XCTAssertThrowsError(try reply.play())
    }

    @MainActor func testPlayerClockAndFinishWithSilentFrames() throws {
        // MPEG-2 Layer III, 16 kHz mono and no coded samples. The app's signal check rejects silence.
        let frame = Data([0xff, 0xf3, 0x28, 0xc4]) + Data(repeating: 0, count: 68)
        let bytes = (0..<20).reduce(Data()) { data, _ in data + frame }
        let reply = try SpokenReply(id: UUID().uuidString, size: bytes.count)
        try reply.append(offset: 0, size: bytes.count, data: bytes.base64EncodedString())
        let finished = expectation(description: "The system player releases the reply")
        var position = 0
        reply.position = { position = max(position, $0) }
        reply.ended = { success in
            XCTAssertTrue(success)
            finished.fulfill()
        }
        try reply.play()
        wait(for: [finished], timeout: 4)
        XCTAssertGreaterThan(position, 0)
        XCTAssertThrowsError(try reply.play())
    }
}
