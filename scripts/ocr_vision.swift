// Native macOS OCR with Apple's Vision framework.
//
// Why: tesseract on a 5120x2880 Retina screenshot takes ~4.6 s for a full
// screen. Vision returns the same word boxes in a few hundred milliseconds and
// is markedly better at small UI text. This program reads a PNG (produced by
// `screencapture`), OCRs it with VNRecognizeTextRequest, and prints word boxes
// in SCREEN POINTS (the coordinate space mouse clicks use) as JSON.
//
// Usage: ocr_vision <image.png> [--screen-points <w> <h>] [--lang eng] [--min-conf 0]
// Output: {"engine":"vision","words":[{text,conf,left,top,width,height,cx,cy}],"count":n,"image":{"width":..,"height":..}}

import Foundation
import Vision
import AppKit
import CoreGraphics

struct Options {
    var path: String
    var screenW: Double?
    var screenH: Double?
    var lang: String = "en-US"
    var minConf: Double = 0
    var maxWidth: Int = 2560
}

func parseArgs() -> Options {
    var args = Array(CommandLine.arguments.dropFirst())
    guard !args.isEmpty else {
        FileHandle.standardError.write("usage: ocr_vision <image.png> [--screen-points w h]\n".data(using: .utf8)!)
        exit(2)
    }
    var opts = Options(path: args.removeFirst())
    while !args.isEmpty {
        let flag = args.removeFirst()
        switch flag {
        case "--screen-points":
            if args.count >= 2, let w = Double(args.removeFirst()), let h = Double(args.removeFirst()) {
                opts.screenW = w; opts.screenH = h
            }
        case "--lang":
            if let value = args.first { opts.lang = value; args.removeFirst() }
        case "--min-conf":
            if let value = args.first, let conf = Double(value) { opts.minConf = conf; args.removeFirst() }
        case "--max-width":
            if let value = args.first, let width = Int(value) { opts.maxWidth = max(512, width); args.removeFirst() }
        default:
            break
        }
    }
    return opts
}

func fail(_ message: String) -> Never {
    let payload: [String: Any] = ["ok": false, "engine": "vision", "error": message, "words": [], "count": 0]
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       let text = String(data: data, encoding: .utf8) {
        print(text)
    }
    exit(1)
}

let opts = parseArgs()

guard let imageSource = CGImageSourceCreateWithURL(URL(fileURLWithPath: opts.path) as CFURL, nil),
      let cgImage = CGImageSourceCreateImageAtIndex(imageSource, 0, nil) else {
    fail("cannot read image: \(opts.path)")
}

let pixelW = Double(cgImage.width)
let pixelH = Double(cgImage.height)

// Screenshots are device pixels; mouse coordinates are points. Convert by the
// screenshot's pixels-per-point ratio (falls back to NSScreen's main display).
var pointW = opts.screenW
var pointH = opts.screenH
if pointW == nil || pointH == nil {
    // CGDisplayBounds needs no AppKit window server session, so it also works
    // when the helper is spawned by a background process where NSScreen.main is
    // nil — without it the fallback would report device pixels as points (2x).
    let bounds = CGDisplayBounds(CGMainDisplayID())
    if bounds.width > 0 && bounds.height > 0 {
        pointW = Double(bounds.width)
        pointH = Double(bounds.height)
    } else if let screen = NSScreen.main {
        let scale = screen.backingScaleFactor
        pointW = pixelW / Double(scale)
        pointH = pixelH / Double(scale)
    } else {
        pointW = pixelW
        pointH = pixelH
    }
}
// ratio is set after the OCR downscale: boxes come from the work image, and
// must be divided by the work image's pixels-per-point (not the source's).
var ratioX = pixelW / (pointW ?? pixelW)
var ratioY = pixelH / (pointH ?? pixelH)

// Vision's accurate recognizer is pathological on a full Retina screenshot
// (25 s for 5120x2880) but runs in ~180 ms once the image is at 2560 wide, with
// MORE words found, not fewer. So downscale anything wider than maxOCRWidth.
let maxOCRWidth = opts.maxWidth
var workImage = cgImage
var workW = pixelW
var workH = pixelH
if pixelW > Double(maxOCRWidth) {
    let scale = Double(maxOCRWidth) / pixelW
    let targetW = max(1, Int(pixelW * scale))
    let targetH = max(1, Int(pixelH * scale))
    if let ctx = CGContext(
        data: nil, width: targetW, height: targetH, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) {
        ctx.interpolationQuality = .high
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
        if let scaled = ctx.makeImage() {
            workImage = scaled
            workW = Double(targetW)
            workH = Double(targetH)
        }
    }
}
ratioX = workW / (pointW ?? workW)
ratioY = workH / (pointH ?? workH)

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
request.recognitionLanguages = [opts.lang]

let handler = VNImageRequestHandler(cgImage: workImage, options: [:])
do {
    try handler.perform([request])
} catch {
    fail("vision request failed: \(error.localizedDescription)")
}

var words: [[String: Any]] = []
for observation in (request.results ?? []) {
    guard let candidate = observation.topCandidates(1).first else { continue }
    let text = candidate.string
    // VNRecognizedText gives a box per substring range, so split the line into
    // whitespace-separated words and keep each word's own box.
    var index = text.startIndex
    while index < text.endIndex {
        while index < text.endIndex, text[index].isWhitespace { index = text.index(after: index) }
        guard index < text.endIndex else { break }
        var end = index
        while end < text.endIndex, !text[end].isWhitespace { end = text.index(after: end) }
        let range = index..<end
        let word = String(text[range])
        index = end
        guard let box = try? candidate.boundingBox(for: range) else { continue }
        let rect = box.boundingBox  // normalized, origin bottom-left
        let leftPx = Double(rect.minX) * workW
        let rightPx = Double(rect.maxX) * workW
        let topPx = (1.0 - Double(rect.maxY)) * workH
        let bottomPx = (1.0 - Double(rect.minY)) * workH
        let left = Int((leftPx / ratioX).rounded())
        let top = Int((topPx / ratioY).rounded())
        let width = max(1, Int(((rightPx - leftPx) / ratioX).rounded()))
        let height = max(1, Int(((bottomPx - topPx) / ratioY).rounded()))
        let conf = Double(candidate.confidence) * 100.0
        if conf < opts.minConf { continue }
        words.append([
            "text": word,
            "conf": (conf * 10).rounded() / 10,
            "left": left,
            "top": top,
            "width": width,
            "height": height,
            "cx": left + width / 2,
            "cy": top + height / 2,
        ])
    }
}

let payload: [String: Any] = [
    "ok": true,
    "engine": "vision",
    "words": words,
    "count": words.count,
    "coordinate_space": "points",
    "image": ["width": Int(pixelW), "height": Int(pixelH)],
    "ocr_image": ["width": Int(workW), "height": Int(workH)],
    "screen": ["width": Int(pointW ?? pixelW), "height": Int(pointH ?? pixelH)],
]
if let data = try? JSONSerialization.data(withJSONObject: payload),
   let text = String(data: data, encoding: .utf8) {
    print(text)
} else {
    fail("could not serialize result")
}
