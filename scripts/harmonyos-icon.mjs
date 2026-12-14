// The packager embeds these AppScope resources in its DevEco project template.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const [mark, media] = process.argv.slice(2);
const size = 1024;
const transparent = { r: 0, g: 0, b: 0, alpha: 0 };
// Remove the transparent margin in the brand master before fitting its silhouette.
const foreground = await sharp(mark).trim({ background: transparent, threshold: 0 }).toBuffer();
await Promise.all([
  sharp(foreground).resize(size, size, { fit: 'fill' })
    .png().toFile(path.join(media, 'icon_foreground.png')),
  sharp({ create: { width: size, height: size, channels: 3, background: 'black' } })
    .png().toFile(path.join(media, 'icon_background.png')),
  writeFile(path.join(media, 'layered_icon.json'), JSON.stringify({
    'layered-image': { foreground: '$media:icon_foreground', background: '$media:icon_background' },
  }, null, 2) + '\n'),
]);
