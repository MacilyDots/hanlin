import path from 'node:path'
import { startStandaloneUi } from '../../../tools/hanlin-ui.mjs'

const payload = JSON.parse(process.argv[2] || '{}')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const options = {
  ...payload.start,
  prefsFile: payload.start?.prefsFile ?? (payload.start?.dataDir ? path.join(payload.start.dataDir, 'test-prefs.json') : undefined),
  launchBrowser: false,
  exitProcess: true,
}
if (payload.fakeJobDelayMs) {
  options.runExtractJob = async () => {
    await delay(payload.fakeJobDelayMs)
    return {
      result: { status: 'completed', summary: { pending_inserted: 1, duplicate_at_write: 0, gate_blocked: 0 } },
      merge: { inserted: 1, duplicates: 0, held: 0, details: [] },
    }
  }
}
try {
  const controller = await startStandaloneUi(options)
  process.stdout.write('READY ' + JSON.stringify({
    url: controller.url, origin: controller.origin, port: controller.port, pid: process.pid,
  }) + '\n')
} catch (error) {
  process.stderr.write(String(error?.stack ?? error) + '\n')
  process.exit(1)
}
