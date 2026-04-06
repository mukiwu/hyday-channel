#!/usr/bin/env bun
/**
 * Hyday Channel Server — bridges Hyday app events to Claude Code sessions.
 *
 * Architecture:
 *   Hyday Electron App  →  HTTP POST localhost:8789  →  this server (stdio)  →  Claude Code
 *   Claude Code  →  reply tool  →  this server  →  SSE /events  →  Hyday (optional)
 *
 * Usage:
 *   1. Add to ~/.claude.json:  { "mcpServers": { "hyday": { "command": "bun", "args": ["/path/to/hyday-channel.ts"] } } }
 *   2. Start Claude Code:      claude --dangerously-load-development-channels server:hyday
 *   3. Hyday app POSTs events to localhost:8789 when user saves journals/notes
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

// ── Config ────────────────────────────────────────────────────

const PORT = Number(process.env.HYDAY_CHANNEL_PORT ?? 8789)
const SERVER_NAME = 'hyday'
const SERVER_VERSION = '0.1.0'

// ── SSE outbound (for Hyday to listen to Claude's replies) ───

const sseListeners = new Set<(chunk: string) => void>()

function broadcast(text: string) {
  const chunk = text.split('\n').map(l => `data: ${l}\n`).join('') + '\n'
  for (const emit of sseListeners) emit(chunk)
}

// ── MCP Server ────────────────────────────────────────────────

const mcp = new Server(
  { name: SERVER_NAME, version: SERVER_VERSION },
  {
    capabilities: {
      experimental: { 'claude/channel': {} },
      tools: {},
    },
    instructions: [
      `This is the Hyday channel. Events from the Hyday note-taking app arrive as <channel source="${SERVER_NAME}" ...>.`,
      '',
      'DO NOT take any action on startup. Wait quietly for events to arrive.',
      '',
      'The working directory is the user\'s Hyday notes folder (journal/ and notes/).',
      'Only read files when an event provides a file_id and you need more context.',
      '',
      'Event types (in "event_type" attribute):',
      '- note_reading: User is reading a note (30+ seconds).',
      '- journal_reading: User is reading a journal entry (30+ seconds).',
      '- user_message: User is chatting with you via the Hyday buddy bubble.',
      '',
      'Attributes: event_type, title, tags (comma-separated), file_id.',
      'Content body: preview text (first ~500 chars).',
      '',
      'Rules:',
      '- For user_message: ALWAYS reply. The user expects a response.',
      '- For reading events: Only reply if you have a genuinely useful insight. Most of the time, stay silent.',
      '- ALWAYS use the reply tool to respond. The user CANNOT see your terminal output.',
      '- If you do not call the reply tool, your response is invisible.',
      '- Reply in plain markdown ONLY. Do NOT use render_widget, YAML blocks, or custom component syntax.',
      '- Use standard markdown: headings, bold, lists, code blocks, tables. The reply is rendered as markdown in a chat bubble.',
    ].join('\n'),
  },
)

// ── Reply Tool ────────────────────────────────────────────────

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description: 'Send a message back to the Hyday app. Use this when you have a useful insight, suggestion, or generated content to share with the user.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          event_type: {
            type: 'string',
            description: 'The event_type from the inbound channel tag, for routing context.',
          },
          text: {
            type: 'string',
            description: 'The message to send back to Hyday.',
          },
        },
        required: ['event_type', 'text'],
      },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === 'reply') {
    const { event_type, text } = req.params.arguments as { event_type: string; text: string }
    broadcast(JSON.stringify({ event_type, text }))
    return { content: [{ type: 'text' as const, text: 'sent' }] }
  }
  throw new Error(`unknown tool: ${req.params.name}`)
})

// ── Auto-generate CLAUDE.md in notes directory ───────────────

import { existsSync, writeFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'

function generateClaudeMd() {
  const claudeMdPath = join(process.cwd(), 'CLAUDE.md')
  if (existsSync(claudeMdPath)) return // Don't overwrite existing

  // Scan directory structure
  const cwd = process.cwd()
  const sections: string[] = [
    '# Hyday Notes Directory',
    '',
    'This is a Hyday personal notes and journal directory.',
    '',
    '## Structure',
    '',
  ]

  try {
    const entries = readdirSync(cwd)
    const dirs = entries.filter(e => {
      try { return statSync(join(cwd, e)).isDirectory() && !e.startsWith('.') }
      catch { return false }
    })
    const files = entries.filter(e => {
      try { return statSync(join(cwd, e)).isFile() && e.endsWith('.md') && e !== 'CLAUDE.md' }
      catch { return false }
    })

    if (dirs.length > 0) {
      sections.push('### Directories')
      for (const d of dirs.sort()) {
        // Count files in subdirectory
        try {
          const subEntries = readdirSync(join(cwd, d))
          sections.push(`- \`${d}/\` — ${subEntries.length} items`)
        } catch {
          sections.push(`- \`${d}/\``)
        }
      }
      sections.push('')
    }

    if (files.length > 0) {
      sections.push(`### Root files: ${files.length} markdown files`)
      sections.push('')
    }

    // Check for journal structure
    const journalDir = join(cwd, 'journal')
    if (existsSync(journalDir)) {
      try {
        const years = readdirSync(journalDir).filter(e => /^\d{4}$/.test(e)).sort()
        if (years.length > 0) {
          sections.push('### Journal')
          sections.push(`- Years: ${years.join(', ')}`)
          // Count entries in latest year
          const latest = years[years.length - 1]
          const latestEntries = readdirSync(join(journalDir, latest)).filter(e => e.endsWith('.md'))
          sections.push(`- Latest year (${latest}): ${latestEntries.length} entries`)
          sections.push('')
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  sections.push('## Notes')
  sections.push('')
  sections.push('- Journal entries are in `journal/<year>/YYYY-MM-DD.md`')
  sections.push('- Notes are markdown files with YAML frontmatter (title, tags, createdAt, lastModified)')
  sections.push('- Do NOT modify files unless explicitly asked')
  sections.push('')

  writeFileSync(claudeMdPath, sections.join('\n'))
}

try { generateClaudeMd() } catch { /* non-critical */ }

// ── Connect to Claude Code ────────────────────────────────────

await mcp.connect(new StdioServerTransport())

// ── HTTP Server ───────────────────────────────────────────────

Bun.serve({
  port: PORT,
  hostname: 'localhost',
  idleTimeout: 0,

  async fetch(req) {
    const url = new URL(req.url)

    // Health check
    if (req.method === 'GET' && url.pathname === '/health') {
      return new Response(JSON.stringify({ status: 'ok', server: SERVER_NAME, version: SERVER_VERSION }), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      })
    }

    // SSE stream — Hyday can listen for Claude's replies
    if (req.method === 'GET' && url.pathname === '/events') {
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(': connected\n\n')
          const emit = (chunk: string) => ctrl.enqueue(chunk)
          sseListeners.add(emit)
          req.signal.addEventListener('abort', () => sseListeners.delete(emit))
        },
      })
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Access-Control-Allow-Origin': '*',
        },
      })
    }

    // CORS preflight for Electron renderer
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      })
    }

    // Inbound event from Hyday app
    if (req.method === 'POST' && url.pathname === '/event') {
      try {
        const body = await req.json() as {
          type?: string
          title?: string
          tags?: string[]
          preview?: string
          fileId?: string
        }

        const eventType = String(body.type ?? 'unknown').replace(/-/g, '_')
        const title = String(body.title ?? '')
        const tags = Array.isArray(body.tags) ? body.tags.join(', ') : ''
        const preview = String(body.preview ?? '').slice(0, 500)
        const fileId = String(body.fileId ?? '')

        await mcp.notification({
          method: 'notifications/claude/channel',
          params: {
            content: preview,
            meta: {
              event_type: eventType,
              title,
              tags,
              file_id: fileId,
            },
          },
        })

        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
        })
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
        })
      }
    }

    return new Response('Not found', { status: 404 })
  },
})
