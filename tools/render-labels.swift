// Draws short labels (a caption, a clock, a list of who is who) as PNG pictures, for the videos that tools/huddle-validate.cjs makes.
// ffmpeg here has no text filter, and a label needs real type, so the words are set with the system's own fonts and written out as
// pictures that ffmpeg lays over the frames.
//
//   swiftc -O tools/render-labels.swift -o render-labels && ./render-labels jobs.json
//
// jobs.json is a list of { "out": "x.png", "lines": [{ "text": "...", "size": 34, "weight": "bold", "color": "#ffffff" }],
//   "bg": "#14141c" or "none", "alpha": 0.86, "padding": 26, "gap": 10, "radius": 16, "minWidth": 0, "maxWidth": 0 (no wrapping), "align": "left" | "center" }.
// Sizes are in output pixels: the label is exactly as big as it will be on the video's canvas.
import Foundation
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers

struct Line: Decodable { var text: String; var size: Double?; var weight: String?; var color: String? }
struct Job: Decodable {
  var out: String
  var lines: [Line]
  var bg: String?
  var alpha: Double?
  var padding: Double?
  var gap: Double?
  var radius: Double?
  var minWidth: Double?
  var align: String?
  var maxWidth: Double?        // wrap every line to this many pixels of text (the padding is on top of it)
}

func color(_ hex: String?, alpha: Double = 1) -> CGColor {
  var h = (hex ?? "#ffffff").trimmingCharacters(in: CharacterSet(charactersIn: "#"))
  if h.count == 3 { h = h.map { "\($0)\($0)" }.joined() }
  var v: UInt64 = 0
  Scanner(string: h).scanHexInt64(&v)
  return CGColor(red: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: CGFloat(alpha))
}

func font(_ size: Double, _ weight: String?) -> CTFont {
  let w: CGFloat = weight == "bold" ? 0.62 : (weight == "medium" ? 0.23 : 0)
  return CTFontCreateUIFontForLanguage(.system, CGFloat(size), nil).map { base in
    let traits = [kCTFontWeightTrait: w] as CFDictionary
    let desc = CTFontDescriptorCreateWithAttributes([kCTFontTraitsAttribute: traits] as CFDictionary)
    return CTFontCreateCopyWithAttributes(base, CGFloat(size), nil, desc)
  } ?? CTFontCreateWithName("Helvetica" as CFString, CGFloat(size), nil)
}

func ctLine(_ l: Line) -> (CTLine, CGFloat, CGFloat, CGFloat) {
  let f = font(l.size ?? 32, l.weight)
  let attrs: [NSAttributedString.Key: Any] = [
    NSAttributedString.Key(kCTFontAttributeName as String): f,
    NSAttributedString.Key(kCTForegroundColorAttributeName as String): color(l.color)
  ]
  let line = CTLineCreateWithAttributedString(NSAttributedString(string: l.text, attributes: attrs))
  var ascent: CGFloat = 0, descent: CGFloat = 0, leading: CGFloat = 0
  let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
  return (line, width, ascent, descent)
}

/// A line broken at spaces into lines no wider than maxWidth, each with the style of the one it came from.
func wrapped(_ l: Line, _ maxWidth: Double?) -> [Line] {
  guard let maxWidth = maxWidth, maxWidth > 0 else { return [l] }
  var out: [Line] = []
  var current = ""
  for word in l.text.split(separator: " ", omittingEmptySubsequences: true) {
    let candidate = current.isEmpty ? String(word) : current + " " + word
    var probe = l; probe.text = candidate
    if !current.isEmpty && Double(ctLine(probe).1) > maxWidth {
      var done = l; done.text = current; out.append(done)
      current = String(word)
    } else { current = candidate }
  }
  if !current.isEmpty { var last = l; last.text = current; out.append(last) }
  return out.isEmpty ? [l] : out
}

func render(_ job: Job) -> Bool {
  let pad = CGFloat(job.padding ?? 24), gap = CGFloat(job.gap ?? 8)
  let lines = job.lines.flatMap { wrapped($0, job.maxWidth) }.map { ctLine($0) }
  var w = (lines.map { $0.1 }.max() ?? 10) + pad * 2
  w = max(w, CGFloat(job.minWidth ?? 0))
  var h = pad * 2 + gap * CGFloat(max(0, lines.count - 1))
  for l in lines { h += l.2 + l.3 }
  let width = Int(ceil(w)), height = Int(ceil(h))
  guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
  ctx.setAllowsAntialiasing(true); ctx.setShouldSmoothFonts(true); ctx.setShouldAntialias(true)
  if let bg = job.bg, bg != "none" {
    ctx.setFillColor(color(bg, alpha: job.alpha ?? 0.9))
    let r = CGFloat(job.radius ?? 14)
    ctx.addPath(CGPath(roundedRect: CGRect(x: 0, y: 0, width: width, height: height), cornerWidth: r, cornerHeight: r, transform: nil))
    ctx.fillPath()
  }
  var y = CGFloat(height) - pad
  for (i, l) in lines.enumerated() {
    y -= l.2
    let x: CGFloat = job.align == "center" ? (CGFloat(width) - l.1) / 2 : pad
    ctx.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(l.0, ctx)
    y -= l.3 + (i < lines.count - 1 ? gap : 0)
  }
  guard let image = ctx.makeImage(),
        let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: job.out) as CFURL, UTType.png.identifier as CFString, 1, nil) else { return false }
  CGImageDestinationAddImage(dest, image, nil)
  return CGImageDestinationFinalize(dest)
}

guard CommandLine.arguments.count > 1, let data = FileManager.default.contents(atPath: CommandLine.arguments[1]),
      let jobs = try? JSONDecoder().decode([Job].self, from: data) else {
  FileHandle.standardError.write("usage: render-labels jobs.json\n".data(using: .utf8)!)
  exit(2)
}
var failed = 0
for job in jobs where !render(job) { failed += 1; FileHandle.standardError.write("could not draw \(job.out)\n".data(using: .utf8)!) }
print("drew \(jobs.count - failed) of \(jobs.count) labels")
exit(failed == 0 ? 0 : 1)
