import XCTest
@testable import SonoraAudioPlugin

final class EqualizerTests: XCTestCase {
    func testBandLayoutMatchesSonora() {
        XCTAssertEqual(EqualizerBands.all.map { $0.frequency },
                       [60, 150, 400, 1000, 2500, 6000, 12000])
        XCTAssertEqual(EqualizerBands.count, 7)
    }

    func testZeroGainIsIdentity() {
        for band in EqualizerBands.all {
            let c = BiquadCoefficients.make(band: band, gainDb: 0, sampleRate: 44100)
            XCTAssertEqual(c.b0, 1, accuracy: 1e-12)
            XCTAssertEqual(c.b1, 0, accuracy: 1e-12)
            XCTAssertEqual(c.a1, 0, accuracy: 1e-12)
        }
    }

    func testLowShelfDcGainEqualsBoost() {
        // H(1) = (b0+b1+b2) / (1+a1+a2) should be 10^(6/20) for +6 dB.
        let band = EqualizerBands.all[0]
        let c = BiquadCoefficients.make(band: band, gainDb: 6, sampleRate: 44100)
        let dcGain = (c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2)
        XCTAssertEqual(dcGain, pow(10, 6.0 / 20), accuracy: 0.01)
    }

    func testHighShelfNyquistGainEqualsBoost() {
        // H(-1) = (b0-b1+b2) / (1-a1+a2) should be 10^(5/20) for +5 dB.
        let band = EqualizerBands.all[6]
        let c = BiquadCoefficients.make(band: band, gainDb: 5, sampleRate: 44100)
        let nyquistGain = (c.b0 - c.b1 + c.b2) / (1 - c.a1 + c.a2)
        XCTAssertEqual(nyquistGain, pow(10, 5.0 / 20), accuracy: 0.01)
    }

    func testSettingsNormalizationAndTrim() {
        let settings = EqSettings(enabled: true,
                                  gains: [6, 4, 1, 0, 0, 0, 99],
                                  preamp: 3).normalized()
        XCTAssertEqual(settings.gains[6], 12)
        XCTAssertEqual(settings.preamp, 0)
        // trim = preamp - maxGain = 0 - 12 dB
        XCTAssertEqual(settings.levelGain, pow(10, -12.0 / 20), accuracy: 1e-9)
        XCTAssertEqual(EqSettings(enabled: false, gains: [6], preamp: -6)
            .normalized().levelGain, 1)
    }

    func testRelativePathResolvesUnderDocuments() {
        let url = PathResolver.resolve("downloads/ytm_abc.m4a")
        XCTAssertTrue(url.path.hasPrefix(PathResolver.documentsDirectory.path))
        XCTAssertTrue(url.path.hasSuffix("downloads/ytm_abc.m4a"))
    }
}
