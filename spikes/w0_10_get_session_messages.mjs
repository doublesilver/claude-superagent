// W0 #10b: does getSessionMessages() read a local transcript with no API key and no network?
// Run: env -u ANTHROPIC_API_KEY node spikes/w0_10_get_session_messages.mjs <sdk.mjs path> <sessionId> <uuid,...>
const [, , sdkPath, sessionId, uuidCsv] = process.argv
const { getSessionMessages } = await import(sdkPath)
const msgs = await getSessionMessages(sessionId, {})
const want = (uuidCsv || '').split(',').filter(Boolean)
const found = want.map((u) => ({ uuid: u.slice(0, 8), asMessageUuid: msgs.some((m) => m.uuid === u) }))
console.log(JSON.stringify({
  apiKeyPresent: 'ANTHROPIC_API_KEY' in process.env,
  count: msgs.length,
  types: msgs.map((m) => m.type).join(','),
  firstKeys: msgs[0] ? Object.keys(msgs[0]) : [],
  found,
}, null, 1))
