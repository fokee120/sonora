import XCTest
@testable import SonoraAudioPlugin

final class BoundedRangeLoaderTests: XCTestCase {
    func testLoaderURLRewritesSchemeAndPreservesQuery() {
        let upstream = URL(string: "https://rr1---sn.example.googlevideo.com/videoplayback?expire=123&itag=140")!
        let rewritten = BoundedRangeLoader.loaderURL(for: upstream)
        XCTAssertEqual(rewritten?.scheme, "sonora-stream")
        XCTAssertEqual(rewritten?.host, "rr1---sn.example.googlevideo.com")
        XCTAssertEqual(rewritten?.path, "/videoplayback")
        XCTAssertTrue(rewritten?.query?.contains("itag=140") ?? false)
    }

    func testLoaderURLRejectsLocalFiles() {
        XCTAssertNil(BoundedRangeLoader.loaderURL(
            for: URL(fileURLWithPath: "/tmp/song.m4a")))
    }

    func testContentTypeMapping() {
        XCTAssertEqual(BoundedRangeLoader.contentType(forMimeType: "audio/mp4"),
                       "com.apple.m4a-audio")
        XCTAssertEqual(BoundedRangeLoader.contentType(forMimeType: nil),
                       "com.apple.m4a-audio")
        XCTAssertEqual(BoundedRangeLoader.contentType(forMimeType: "audio/mpeg"),
                       "public.mp3")
    }

    func testTotalLengthFromContentRange() {
        XCTAssertEqual(BoundedRangeLoader.totalLength(
            fromContentRange: "bytes 0-1048575/3456789"), 3456789)
        XCTAssertEqual(BoundedRangeLoader.totalLength(
            fromContentRange: "bytes */3456789"), 3456789)
        XCTAssertNil(BoundedRangeLoader.totalLength(
            fromContentRange: "bytes 0-1048575/*"))
        XCTAssertNil(BoundedRangeLoader.totalLength(fromContentRange: nil))
        XCTAssertNil(BoundedRangeLoader.totalLength(fromContentRange: "garbage"))
    }

    func testChunkRangeIsBoundedByChunkSizeRemainingAndTotal() {
        let mib = BoundedRangeLoader.chunkBytes
        // To-end request: full bounded chunk.
        XCTAssertEqual(BoundedRangeLoader.chunkRange(
            offset: 0, remaining: nil, totalLength: 10 * mib), 0...(mib - 1))
        // Small probe: only what AVPlayer asked for.
        XCTAssertEqual(BoundedRangeLoader.chunkRange(
            offset: 0, remaining: 65536, totalLength: 10 * mib), 0...65535)
        // Tail chunk clamped to the known total.
        XCTAssertEqual(BoundedRangeLoader.chunkRange(
            offset: 10 * mib - 100, remaining: nil, totalLength: 10 * mib),
            (10 * mib - 100)...(10 * mib - 1))
        // At/past EOF and nothing-owed both finish empty.
        XCTAssertNil(BoundedRangeLoader.chunkRange(
            offset: 10 * mib, remaining: nil, totalLength: 10 * mib))
        XCTAssertNil(BoundedRangeLoader.chunkRange(
            offset: 0, remaining: 0, totalLength: 10 * mib))
        // Unknown total still bounds the chunk.
        XCTAssertEqual(BoundedRangeLoader.chunkRange(
            offset: 5, remaining: nil, totalLength: nil), 5...(5 + mib - 1))
    }
}
