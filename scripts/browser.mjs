import { createRequire } from 'node:module';

export async function launchChromium() {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
  return chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
}
