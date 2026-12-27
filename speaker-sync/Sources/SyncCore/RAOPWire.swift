import CommonCrypto
import Foundation
import Security

/// 에어플레이 1(RAOP)로 소리를 보낼 때 쓰는 바이트 형식들. 네트워크 없이 테스트할 수 있게 계산만 모았다.
///
/// 공개된 프로토콜 자료와 MIT 라이선스인 philippe44/libraop의 동작을 참고해 새로 썼다.
enum RAOP {
    /// 패킷 하나에 담는 프레임 수. 프로토콜이 정한 값이다.
    static let framesPerPacket = 352
    static let sampleRate = 44100.0

    // MARK: 소리 데이터

    /// 16비트 스테레오 샘플(좌우 번갈아)을 "압축하지 않은 ALAC" 프레임으로 싼다.
    static func alacFrame(_ samples: UnsafePointer<Int16>, frames: Int = framesPerPacket) -> [UInt8] {
        // 머리 23비트: 채널 표시(3비트)=1(스테레오), 19비트 0, 길이 있음(1비트)=0, 2비트 0, 비압축(1비트)=1
        var out = [UInt8](repeating: 0, count: (23 + frames * 32 + 7) / 8)
        out[0] = 0b0010_0000
        out[2] = 0b0000_0010
        // 샘플은 23비트 뒤부터 이어지므로 바이트 경계에서 7비트 밀려 있다.
        var at = 2
        for i in 0..<(frames * 2) {
            let value = UInt16(bitPattern: samples[i])
            out[at] |= UInt8(value >> 15)
            out[at + 1] = UInt8(truncatingIfNeeded: value >> 7)
            out[at + 2] = UInt8(truncatingIfNeeded: value << 1)
            at += 2
        }
        return out
    }

    static func audioPacket(sequence: UInt16, timestamp: UInt32, ssrc: UInt32, first: Bool, payload: [UInt8]) -> [UInt8] {
        var packet: [UInt8] = [0x80, first ? 0xE0 : 0x60]
        packet.append(big: sequence)
        packet.append(big: timestamp)
        packet.append(big: ssrc)
        return packet + payload
    }

    /// "지금(`ntp`) `timestamp`번째 프레임을 보내는 중이고, 그 프레임은 `latency`프레임 뒤에 소리가 나야 한다"는 알림.
    static func syncPacket(timestamp: UInt32, latency: UInt32, ntp: UInt64, first: Bool) -> [UInt8] {
        var packet: [UInt8] = [first ? 0x90 : 0x80, 0xD4, 0x00, 0x07]
        packet.append(big: timestamp &- latency)
        packet.append(big: ntp)
        packet.append(big: timestamp)
        return packet
    }

    /// 스피커가 보낸 시계 맞추기 요청(32바이트)에 대한 답.
    static func timingReply(to request: [UInt8], ntp: UInt64) -> [UInt8]? {
        guard request.count >= 32 else { return nil }
        var reply = Array(request[0..<8])
        reply[1] = 0xD3
        reply += request[24..<32]
        reply.append(big: ntp)
        reply.append(big: ntp)
        return reply
    }

    /// 스피커가 못 받은 패킷을 다시 달라는 요청에서 (첫 번호, 개수)를 읽는다.
    static func resendRequest(_ packet: [UInt8]) -> (first: UInt16, count: UInt16)? {
        guard packet.count >= 8, packet[1] & 0x7F == 0x55 else { return nil }
        return (UInt16(packet[4]) << 8 | UInt16(packet[5]), UInt16(packet[6]) << 8 | UInt16(packet[7]))
    }

    static func resendPacket(_ original: [UInt8]) -> [UInt8] { [0x80, 0xD6, 0x00, 0x01] + original }

    /// 초 단위 시각을 64비트 NTP 형식(위 32비트 초, 아래 32비트 소수)으로 바꾼다.
    static func ntp(seconds: Double) -> UInt64 {
        let whole = seconds.rounded(.down)
        return UInt64(whole) << 32 | UInt64((seconds - whole) * 4_294_967_296)
    }

    // MARK: RTSP

    static func request(
        _ method: String, url: String, sequence: Int, headers: [(String, String)] = [], session: String? = nil,
        contentType: String? = nil, body: [UInt8] = []
    ) -> [UInt8] {
        var text = "\(method) \(url) RTSP/1.0\r\n"
        for (key, value) in headers { text += "\(key): \(value)\r\n" }
        if let contentType { text += "Content-Type: \(contentType)\r\nContent-Length: \(body.count)\r\n" }
        text += "CSeq: \(sequence)\r\nUser-Agent: iTunes/7.6.2 (Macintosh; N;)\r\n"
        if let session { text += "Session: \(session)\r\n" }
        return Array((text + "\r\n").utf8) + body
    }

    struct Response: Equatable {
        var status = 0
        var headers: [String: String] = [:]
        var body: [UInt8] = []
    }

    /// 받은 바이트 앞부분에 완전한 응답이 있으면 응답과 그 길이를 돌려준다. 아직 덜 왔으면 nil.
    static func parseResponse(_ data: [UInt8]) -> (Response, Int)? {
        let marker: [UInt8] = [13, 10, 13, 10]
        guard data.count >= 4, let end = (0...(data.count - 4)).first(where: { Array(data[$0..<($0 + 4)]) == marker })
        else { return nil }
        let lines = String(decoding: data[0..<end], as: UTF8.self).components(separatedBy: "\r\n")
        var response = Response()
        let status = lines[0].split(separator: " ")
        if status.count >= 2 { response.status = Int(status[1]) ?? 0 }
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            response.headers[key] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let length = Int(response.headers["content-length"] ?? "") ?? 0
        guard data.count >= end + 4 + length else { return nil }
        response.body = Array(data[(end + 4)..<(end + 4 + length)])
        return (response, end + 4 + length)
    }

    /// SETUP 응답의 Transport 머리말에서 스피커 쪽 포트 번호를 읽는다.
    static func ports(transport: String) -> (audio: UInt16, control: UInt16, timing: UInt16)? {
        var values: [String: UInt16] = [:]
        for part in transport.split(separator: ";") {
            let pair = part.split(separator: "=", maxSplits: 1)
            if pair.count == 2 { values[pair[0].trimmingCharacters(in: .whitespaces)] = UInt16(pair[1].trimmingCharacters(in: .whitespaces)) }
        }
        guard let audio = values["server_port"], let control = values["control_port"] else { return nil }
        return (audio, control, values["timing_port"] ?? 0)
    }

    static func sdp(sessionID: String, local: String, remote: String, key: (rsaKey: [UInt8], iv: [UInt8])?) -> String {
        var text = "v=0\r\no=iTunes \(sessionID) 0 IN IP4 \(local)\r\ns=iTunes\r\nc=IN IP4 \(remote)\r\nt=0 0\r\n"
        text += "m=audio 0 RTP/AVP 96\r\na=rtpmap:96 AppleLossless\r\n"
        text += "a=fmtp:96 \(framesPerPacket) 0 16 40 10 14 2 255 0 0 \(Int(sampleRate))\r\n"
        if let key {
            let strip = { (bytes: [UInt8]) in Data(bytes).base64EncodedString().replacingOccurrences(of: "=", with: "") }
            text += "a=rsaaeskey:\(strip(key.rsaKey))\r\na=aesiv:\(strip(key.iv))\r\n"
        }
        return text
    }

    // MARK: 암호화 (오래된 스피커 일부가 요구한다)

    enum Protection: Equatable { case none, rsa }

    /// 스피커가 알리는 암호화 종류 목록(`et`)을 보고 어떻게 보낼지 정한다. 암호화 없이 받는 스피커면 그대로 보낸다.
    static func protection(et: String?) -> (protection: Protection, needsAuthSetup: Bool) {
        let types = (et ?? "0").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        let clear = types.isEmpty || types.contains("0") || types.contains("4")
        return (!clear && types.contains("1") ? .rsa : .none, types.contains("4"))
    }

    /// 에어플레이 1 기기들이 공통으로 쓰는, 널리 공개된 RSA 공개 키.
    static let publicModulus =
        "59dE8qLieItsH1WgjrcFRKj6eUWqi+bGLOX1HL3U3GhC/j0Qg90u3sG/1CUtwC"
        + "5vOYvfDmFI6oSFXi5ELabWJmT2dKHzBJKa3k9ok+8t9ucRqMd6DZHJ2YCCLlDR"
        + "KSKv6kDqnw4UwPdpOMXziC/AMj3Z/lUVX1G7WSHCAWKf1zNS1eLvqr+boEjXuB"
        + "OitnZ/bDzPHrTOZz0Dew0uowxf/+sG+NCK3eQJVxqcaJ/vEHKIVd2M+5qL71yJ"
        + "Q+87X6oV3eaYvt3zWZYD6z5vYTcrtij2VZ9Zmni/UAaHqn9JdsBWLUEpVviYnh"
        + "imNVvYFZeCXg/IdTQ+x4IRdiXNv5hEew=="

    /// 소리 암호화에 쓸 AES 키를 스피커만 풀 수 있게 싼다.
    static func wrapKey(_ key: [UInt8]) -> [UInt8]? {
        guard let modulus = Data(base64Encoded: publicModulus), modulus.count == 256 else { return nil }
        // PKCS#1 RSAPublicKey: SEQUENCE { INTEGER 모듈러스, INTEGER 65537 }
        var der: [UInt8] = [0x30, 0x82, 0x01, 0x0A, 0x02, 0x82, 0x01, 0x01, 0x00]
        der += modulus
        der += [0x02, 0x03, 0x01, 0x00, 0x01]
        let attributes: [CFString: Any] = [
            kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPublic, kSecAttrKeySizeInBits: 2048,
        ]
        guard let publicKey = SecKeyCreateWithData(Data(der) as CFData, attributes as CFDictionary, nil),
            let wrapped = SecKeyCreateEncryptedData(publicKey, .rsaEncryptionOAEPSHA1, Data(key) as CFData, nil)
        else { return nil }
        return Array(wrapped as Data)
    }

    /// 패킷마다 같은 IV로 16바이트 단위만 암호화하고, 남는 끝부분은 그대로 둔다.
    static func encrypt(_ payload: [UInt8], key: [UInt8], iv: [UInt8]) -> [UInt8] {
        let length = payload.count / 16 * 16
        guard length > 0, key.count == 16, iv.count == 16 else { return payload }
        var out = payload
        var moved = 0
        let status = CCCrypt(
            CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), 0, key, 16, iv, payload, length, &out, length, &moved)
        return status == kCCSuccess ? out : payload
    }
}

extension Array where Element == UInt8 {
    mutating func append<T: FixedWidthInteger>(big value: T) {
        Swift.withUnsafeBytes(of: value.bigEndian) { append(contentsOf: $0) }
    }
}
