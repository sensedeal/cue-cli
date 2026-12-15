import { isDeviceVerificationUrl } from './device-auth.js';
import QRCode from './vendor/qr-code/index.js';
import correction from './vendor/qr-code/QRErrorCorrectLevel.js';

const quietZone = 4;

export function renderDeviceQr({ verification_url: url, user_code: userCode }, columns, rows) {
  if (!isDeviceVerificationUrl(url, userCode) || !Number.isInteger(columns) || !Number.isInteger(rows)) return;

  try {
    const code = new QRCode(-1, correction.M);
    code.addData(url);
    code.make();
    const size = code.getModuleCount();
    const width = size + 2 * quietZone;
    if (width >= columns || Math.ceil(width / 2) >= rows) return;

    const dark = (row, col) => row >= 0 && row < size && col >= 0 && col < size && code.isDark(row, col);
    const lines = [];
    for (let row = -quietZone; row < size + quietZone; row += 2) {
      let line = '';
      let previousColor;
      for (let col = -quietZone; col < size + quietZone; col++) {
        // The upper half uses the foreground and the lower half uses the background.
        const color = `\x1b[${dark(row, col) ? 30 : 97};${dark(row + 1, col) ? 40 : 107}m`;
        if (color !== previousColor) line += color;
        line += '▀';
        previousColor = color;
      }
      lines.push(line + '\x1b[0m');
    }
    return lines.join('\n');
  } catch {
    // The link and user code have already been printed.
  }
}
