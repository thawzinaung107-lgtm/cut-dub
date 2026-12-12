import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../server/runtime-config.js'

const base = { DATABASE_URL: 'postgres://localhost/test', SESSION_SECRET: 'a'.repeat(48) }
const production = {
  ...base, NODE_ENV: 'production', COOKIE_SECURE: 'true', MAIL_TRANSPORT: 'smtp',
  SMTP_HOST: 'smtp.example.com', SMTP_PORT: '587',
  FRONTEND_ORIGIN: 'https://cutdub.example.com', PUBLIC_APP_URL: 'https://cutdub.example.com',
}
describe('deployment configuration', () => {
  it('supports hosting PORT and an explicit API_PORT override', () => {
    expect(loadConfig({ ...base, PORT: '8080' }).API_PORT).toBe(8080)
    expect(loadConfig({ ...base, PORT: '8080', API_PORT: '3100' }).API_PORT).toBe(3100)
    expect(() => loadConfig({ ...base, PORT: 'invalid' })).toThrow('API_PORT')
  })
  it('enables frontend serving for production and keeps it opt-in locally', () => {
    expect(loadConfig(base).SERVE_FRONTEND).toBe(false)
    expect(loadConfig(production).SERVE_FRONTEND).toBe(true)
    expect(loadConfig({ ...production, SERVE_FRONTEND: 'false' }).SERVE_FRONTEND).toBe(false)
  })
  it('supports trusting only the local HTTPS proxy', () => {
    expect(loadConfig({ ...production, TRUST_PROXY: 'loopback' }).TRUST_PROXY).toBe('loopback')
    expect(loadConfig(base).TRUST_PROXY).toBe(false)
    expect(loadConfig({ ...base, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true)
  })
  it('rejects broken production cookie, mail, public URL, and placeholder settings', () => {
    for (const override of [
      { COOKIE_SECURE: 'false' }, { MAIL_TRANSPORT: 'file' }, { SMTP_HOST: '' },
      { PUBLIC_APP_URL: 'http://localhost:5173' }, { FRONTEND_ORIGIN: 'http://localhost:5173' },
      { PUBLIC_APP_URL: 'https://other.example.com' },
      { PUBLIC_APP_URL: 'https://cutdub.example.com/path' },
      { SESSION_SECRET: 'replace-with-at-least-32-random-characters' },
    ]) expect(() => loadConfig({ ...production, ...override })).toThrow()
  })
})
