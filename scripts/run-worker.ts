const workers: Record<string, string> = {
  processing: '../server/processing/index.js',
  translation: '../server/translation/index.js',
  recap: '../server/recap/index.js',
  voice: '../server/voice/index.js',
  render: '../server/render/index.js',
}
const worker = workers[process.argv[2] ?? '']
if (!worker) throw new Error('Choose a worker: processing, translation, recap, voice, render')
await import(worker)
