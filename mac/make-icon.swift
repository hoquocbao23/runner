// Vẽ icon app (nền bo góc xanh + nút play) ra một thư mục .iconset. Dùng bởi build-app.sh.
import Cocoa

let out = CommandLine.arguments[1]
try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)

func render(_ px: Int) -> Data {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8,
                             samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                             colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  let s = CGFloat(px)
  let inset = s * 0.1
  let rect = NSRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
  let bg = NSBezierPath(roundedRect: rect, xRadius: s * 0.18, yRadius: s * 0.18)
  NSGradient(starting: NSColor(red: 0.20, green: 0.83, blue: 0.45, alpha: 1),
             ending: NSColor(red: 0.05, green: 0.55, blue: 0.30, alpha: 1))!.draw(in: bg, angle: -90)
  // 3 thanh "log" mờ phía sau
  NSColor(white: 1, alpha: 0.22).setFill()
  for (i, w) in [0.46, 0.34, 0.40].enumerated() {
    NSBezierPath(roundedRect: NSRect(x: s * 0.22, y: s * (0.30 + 0.14 * CGFloat(i)), width: s * w, height: s * 0.06),
                 xRadius: s * 0.03, yRadius: s * 0.03).fill()
  }
  let tri = NSBezierPath()
  tri.move(to: NSPoint(x: s * 0.52, y: s * 0.32))
  tri.line(to: NSPoint(x: s * 0.52, y: s * 0.68))
  tri.line(to: NSPoint(x: s * 0.80, y: s * 0.50))
  tri.close()
  NSColor.white.setFill()
  tri.fill()
  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])!
}

for size in [16, 32, 128, 256, 512] {
  try! render(size).write(to: URL(fileURLWithPath: "\(out)/icon_\(size)x\(size).png"))
  try! render(size * 2).write(to: URL(fileURLWithPath: "\(out)/icon_\(size)x\(size)@2x.png"))
}
