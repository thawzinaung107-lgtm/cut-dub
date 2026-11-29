import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import nodemailer from 'nodemailer'
import { config } from '../config.js'
type EmailMessage = {
  to: string
  subject: string
  text: string
  html: string
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>
}

class FileMailer implements Mailer {
  async send(message: EmailMessage): Promise<void> {
    const directory = join(process.cwd(), config.MAIL_DIR)
    await mkdir(directory, { recursive: true })
    const filename = `${Date.now()}-${message.to.replace(/[^a-z0-9]+/gi, '_')}.json`
    await writeFile(join(directory, filename), JSON.stringify({ ...message, createdAt: new Date().toISOString() }, null, 2), 'utf8')
  }
}

class SmtpMailer implements Mailer {
  private readonly transport = nodemailer.createTransport({ host: config.SMTP_HOST, port: config.SMTP_PORT, secure: config.SMTP_PORT === 465, auth: config.SMTP_USER && config.SMTP_PASSWORD ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } : undefined })

  async send(message: EmailMessage): Promise<void> {
    await this.transport.sendMail({ from: config.MAIL_FROM, ...message })
  }
}

export const mailer: Mailer = config.MAIL_TRANSPORT === 'smtp' ? new SmtpMailer() : new FileMailer()

export function verificationEmail(email: string, token: string): EmailMessage {
  const url = `${config.PUBLIC_APP_URL}/verify-email?token=${encodeURIComponent(token)}`
  return { to: email, subject: 'Verify your Cap & Dub account', text: `Verify your account: ${url}`, html: `<p>Verify your account:</p><p><a href="${url}">${url}</a></p>` }
}

export function passwordResetEmail(email: string, token: string): EmailMessage {
  const url = `${config.PUBLIC_APP_URL}/reset-password?token=${encodeURIComponent(token)}`
  return { to: email, subject: 'Reset your Cap & Dub password', text: `Reset your password: ${url}`, html: `<p>Reset your password:</p><p><a href="${url}">${url}</a></p>` }
}
