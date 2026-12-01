import qrcode from 'qrcode-generator'

/** The dark modules of a QR code as one SVG path, on a grid of `size` × `size` cells. */
export function qrPath(text: string): { size: number; path: string } {
  // Type 0 picks the smallest version that fits; level M survives a projector and a shaky phone.
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const size = qr.getModuleCount()
  let path = ''
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      if (qr.isDark(row, column)) path += `M${column} ${row}h1v1h-1z`
    }
  }
  return { size, path }
}

/** The same code as a standalone SVG document, for drawing onto a canvas. */
export function qrSvg(text: string): string {
  const { size, path } = qrPath(text)
  const quiet = 4
  const full = size + quiet * 2
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-quiet} ${-quiet} ${full} ${full}" shape-rendering="crispEdges"><rect x="${-quiet}" y="${-quiet}" width="${full}" height="${full}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`
}
