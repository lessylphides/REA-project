import XCTest
@testable import SyncCore

final class RAOPTests: XCTestCase {
    /// 스피커가 하는 대로 비트를 하나씩 읽는다.
    struct BitReader {
        let bytes: [UInt8]
        var position = 0
        mutating func read(_ count: Int) -> Int {
            var value = 0
            for _ in 0..<count {
                value = value << 1 | Int(bytes[position / 8] >> (7 - position % 8) & 1)
                position += 1
            }
            return value
        }
    }

    func testAlacFrameCarriesSamplesUnchanged() {
        let samples = (0..<(RAOP.framesPerPacket * 2)).map { _ in Int16.random(in: .min ... .max) }
        let frame = RAOP.alacFrame(samples)
        XCTAssertEqual(frame.count, 1411)
        var bits = BitReader(bytes: frame)
        XCTAssertEqual(bits.read(3), 1)  // 스테레오
        XCTAssertEqual(bits.read(16), 0)
        XCTAssertEqual(bits.read(1), 0)  // 길이는 약속된 352
        XCTAssertEqual(bits.read(2), 0)
        XCTAssertEqual(bits.read(1), 1)  // 압축 안 함
        for sample in samples { XCTAssertEqual(Int16(truncatingIfNeeded: bits.read(16)), sample) }
        XCTAssertEqual(bits.read(frame.count * 8 - bits.position), 0)
    }

    func testAlacFrameEdgeValues() {
        var samples = [Int16](repeating: 0, count: RAOP.framesPerPacket * 2)
        samples[0] = -1
        samples[1] = .min
        samples[703] = .max
        var bits = BitReader(bytes: RAOP.alacFrame(samples))
        _ = bits.read(23)
        XCTAssertEqual(bits.read(16), 0xFFFF)
        XCTAssertEqual(bits.read(16), 0x8000)
        bits.position = 23 + 703 * 16
        XCTAssertEqual(bits.read(16), 0x7FFF)
    }

    func testAudioPacketHeader() {
        let packet = RAOP.audioPacket(sequence: 0x1234, timestamp: 0xDEADBEEF, ssrc: 0x01020304, first: true, payload: [9, 8])
        XCTAssertEqual(packet, [0x80, 0xE0, 0x12, 0x34, 0xDE, 0xAD, 0xBE, 0xEF, 1, 2, 3, 4, 9, 8])
        XCTAssertEqual(RAOP.audioPacket(sequence: 0, timestamp: 0, ssrc: 0, first: false, payload: [])[1], 0x60)
        XCTAssertEqual(Array(RAOP.resendPacket(packet).prefix(6)), [0x80, 0xD6, 0x00, 0x01, 0x80, 0xE0])
    }

    func testSyncPacketSaysWhenAFrameShouldSound() {
        let ntp = RAOP.ntp(seconds: 1000.5)
        XCTAssertEqual(ntp, 1000 << 32 | 0x8000_0000)
        let packet = RAOP.syncPacket(timestamp: 50000, latency: 44100, ntp: ntp, first: true)
        XCTAssertEqual(packet.count, 20)
        XCTAssertEqual(Array(packet[0..<4]), [0x90, 0xD4, 0x00, 0x07])
        XCTAssertEqual(Array(packet[4..<8]), [0, 0, 0x17, 0x0C])  // 50000 - 44100 = 5900
        XCTAssertEqual(Array(packet[8..<16]), [0, 0, 0x03, 0xE8, 0x80, 0, 0, 0])
        XCTAssertEqual(Array(packet[16..<20]), [0, 0, 0xC3, 0x50])
        // 번호가 한 바퀴 돌아도 깨지지 않는다.
        XCTAssertEqual(Array(RAOP.syncPacket(timestamp: 5, latency: 10, ntp: 0, first: false)[0..<8]), [0x80, 0xD4, 0, 7, 0xFF, 0xFF, 0xFF, 0xFB])
    }

    func testTimingReplyEchoesTheSpeakersClock() throws {
        var request = [UInt8](repeating: 0, count: 32)
        request[0] = 0x80
        request[1] = 0xD2
        request[3] = 0x07
        for i in 24..<32 { request[i] = UInt8(i) }
        let reply = try XCTUnwrap(RAOP.timingReply(to: request, ntp: 0x0102_0304_0506_0708))
        XCTAssertEqual(reply.count, 32)
        XCTAssertEqual(Array(reply[0..<4]), [0x80, 0xD3, 0x00, 0x07])
        XCTAssertEqual(Array(reply[8..<16]), Array(24..<32))
        XCTAssertEqual(Array(reply[16..<24]), [1, 2, 3, 4, 5, 6, 7, 8])
        XCTAssertEqual(Array(reply[24..<32]), [1, 2, 3, 4, 5, 6, 7, 8])
        XCTAssertNil(RAOP.timingReply(to: [0x80, 0xD2], ntp: 0))
    }

    func testResendRequest() throws {
        let lost = try XCTUnwrap(RAOP.resendRequest([0x80, 0xD5, 0x00, 0x01, 0x12, 0x34, 0x00, 0x03]))
        XCTAssertEqual(lost.first, 0x1234)
        XCTAssertEqual(lost.count, 3)
        XCTAssertNil(RAOP.resendRequest([0x80, 0xD4, 0, 1, 0, 0, 0, 1]))
        XCTAssertNil(RAOP.resendRequest([0x80, 0xD5]))
    }

    func testRequestText() {
        let bytes = RAOP.request(
            "SET_PARAMETER", url: "rtsp://10.0.0.5/123", sequence: 4, headers: [("Client-Instance", "AB")], session: "77",
            contentType: "text/parameters", body: Array("volume: -15.0\r\n".utf8))
        XCTAssertEqual(
            String(decoding: bytes, as: UTF8.self),
            "SET_PARAMETER rtsp://10.0.0.5/123 RTSP/1.0\r\nClient-Instance: AB\r\n"
                + "Content-Type: text/parameters\r\nContent-Length: 15\r\n"
                + "CSeq: 4\r\nUser-Agent: iTunes/7.6.2 (Macintosh; N;)\r\nSession: 77\r\n\r\nvolume: -15.0\r\n")
    }

    func testParsesResponsesEvenWhenTheyArriveInPieces() throws {
        let text = "RTSP/1.0 200 OK\r\nCSeq: 3\r\nSession: 1A2B;timeout=60\r\n"
            + "Transport: RTP/AVP/UDP;unicast;mode=record;server_port=6000;control_port=6001;timing_port=6002\r\n"
            + "Audio-Latency: 11025\r\nContent-Length: 4\r\n\r\nbody"
        let bytes = Array(text.utf8)
        for cut in [3, 20, bytes.count - 5, bytes.count - 1] { XCTAssertNil(RAOP.parseResponse(Array(bytes[0..<cut]))) }
        let (response, used) = try XCTUnwrap(RAOP.parseResponse(bytes + Array("RTSP/1.0".utf8)))
        XCTAssertEqual(used, bytes.count)
        XCTAssertEqual(response.status, 200)
        XCTAssertEqual(response.headers["audio-latency"], "11025")
        XCTAssertEqual(response.body, Array("body".utf8))
        let ports = try XCTUnwrap(RAOP.ports(transport: response.headers["transport"] ?? ""))
        XCTAssertEqual(ports.audio, 6000)
        XCTAssertEqual(ports.control, 6001)
        XCTAssertEqual(ports.timing, 6002)
        XCTAssertNil(RAOP.ports(transport: "RTP/AVP/UDP;unicast"))
        XCTAssertEqual(RAOP.parseResponse(Array("RTSP/1.0 453 Not Enough Bandwidth\r\n\r\n".utf8))?.0.status, 453)
    }

    func testSdpDescribesTheStream() {
        let plain = RAOP.sdp(sessionID: "42", local: "10.0.0.2", remote: "10.0.0.5", key: nil)
        XCTAssertTrue(plain.hasPrefix("v=0\r\no=iTunes 42 0 IN IP4 10.0.0.2\r\ns=iTunes\r\nc=IN IP4 10.0.0.5\r\nt=0 0\r\n"))
        XCTAssertTrue(plain.hasSuffix("a=rtpmap:96 AppleLossless\r\na=fmtp:96 352 0 16 40 10 14 2 255 0 0 44100\r\n"))
        let locked = RAOP.sdp(sessionID: "42", local: "a", remote: "b", key: ([1, 2, 3, 4], [5]))
        XCTAssertTrue(locked.hasSuffix("a=rsaaeskey:AQIDBA\r\na=aesiv:BQ\r\n"))
    }

    func testChoosesProtectionFromWhatTheSpeakerAdvertises() {
        XCTAssertEqual(RAOP.protection(et: "0,1").protection, .none)
        XCTAssertEqual(RAOP.protection(et: nil).protection, .none)
        XCTAssertEqual(RAOP.protection(et: "1").protection, .rsa)
        XCTAssertEqual(RAOP.protection(et: "0,4").protection, .none)
        XCTAssertTrue(RAOP.protection(et: "0,4").needsAuthSetup)
        XCTAssertFalse(RAOP.protection(et: "0,1").needsAuthSetup)
    }

    func testEncryptionMatchesAesCbcAndLeavesTheTailAlone() throws {
        // NIST SP 800-38A의 AES-128-CBC 첫 블록 예제.
        let key: [UInt8] = [0x2B, 0x7E, 0x15, 0x16, 0x28, 0xAE, 0xD2, 0xA6, 0xAB, 0xF7, 0x15, 0x88, 0x09, 0xCF, 0x4F, 0x3C]
        let iv = (0..<16).map { UInt8($0) }
        let block: [UInt8] = [0x6B, 0xC1, 0xBE, 0xE2, 0x2E, 0x40, 0x9F, 0x96, 0xE9, 0x3D, 0x7E, 0x11, 0x73, 0x93, 0x17, 0x2A]
        let expected: [UInt8] = [0x76, 0x49, 0xAB, 0xAC, 0x81, 0x19, 0xB2, 0x46, 0xCE, 0xE9, 0x8E, 0x9B, 0x12, 0xE9, 0x19, 0x7D]
        XCTAssertEqual(RAOP.encrypt(block + [1, 2, 3], key: key, iv: iv), expected + [1, 2, 3])
        XCTAssertEqual(RAOP.encrypt([1, 2, 3], key: key, iv: iv), [1, 2, 3])
        XCTAssertEqual(RAOP.wrapKey(key)?.count, 256)
    }
}
