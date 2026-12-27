/// 스테레오 딜레이. 딜레이 값이 바뀌면 짧게 교차 페이드해서 "틱" 소리를 막는다.
/// 오디오 스레드에서 쓰므로 `process` 안에서는 메모리를 할당하지 않는다.
final class DelayLine {
    static let fadeFrames = 1024
    private let capacity: Int
    private let mask: Int
    private let storage: UnsafeMutablePointer<Float>
    private var position = 0
    private var current: Int
    private var next: Int
    private var fade = 0

    var maximumDelay: Int { capacity - 1 }

    /// - Parameter minimumCapacity: 담을 수 있는 최대 딜레이(프레임). 2의 거듭제곱으로 올림한다.
    init(minimumCapacity: Int, delay: Int = 0) {
        var size = 1024
        while size <= minimumCapacity { size *= 2 }
        capacity = size
        mask = size - 1
        current = delay
        next = delay
        storage = .allocate(capacity: size * 2)
        storage.initialize(repeating: 0, count: size * 2)
    }

    deinit { storage.deallocate() }

    /// `input`이 nil이면 무음을 넣는다. 입출력 모두 인터리브 형식이며, 모노 입력은 양쪽으로 복사한다.
    func process(
        input: UnsafePointer<Float>?, inputChannels: Int, output: UnsafeMutablePointer<Float>, outputChannels: Int,
        frames: Int, targetDelay: Int, gain: Float = 1
    ) {
        let target = min(max(targetDelay, 0), maximumDelay)
        for frame in 0..<frames {
            if fade == 0 && target != current {
                next = target
                fade = Self.fadeFrames
            }
            let write = (position & mask) * 2
            if let input {
                storage[write] = input[frame * inputChannels]
                storage[write + 1] = input[frame * inputChannels + (inputChannels > 1 ? 1 : 0)]
            } else {
                storage[write] = 0
                storage[write + 1] = 0
            }
            let old = ((position - current) & mask) * 2
            var left = storage[old], right = storage[old + 1]
            if fade > 0 {
                let new = ((position - next) & mask) * 2
                let mix = 1 - Float(fade) / Float(Self.fadeFrames)
                left += (storage[new] - left) * mix
                right += (storage[new + 1] - right) * mix
                fade -= 1
                if fade == 0 { current = next }
            }
            if outputChannels == 1 {
                output[frame] = (left + right) * 0.5 * gain
            } else {
                output[frame * outputChannels] = left * gain
                output[frame * outputChannels + 1] = right * gain
                for channel in 2..<max(2, outputChannels) { output[frame * outputChannels + channel] = 0 }
            }
            position += 1
        }
    }
}
