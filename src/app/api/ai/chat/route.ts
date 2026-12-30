/**
 * AI 分析会话 API（ReAct 对话式分析）
 *
 * POST /api/ai/chat        发送消息，SSE 流式返回 Agent 执行过程
 *   body: { sessionId?: number, community: string, city?: string, message: string }
 *   SSE 事件:
 *     {type:'session',     data:{sessionId}}                       会话就绪
 *     {type:'tool_start',  data:{name, args}}                      开始调用工具
 *     {type:'tool_result', data:{name, ok, summary}}               工具结果摘要
 *     {type:'delta',       data:'文本增量'}                          最终回答流式片段
 *     {type:'finished',    data:{sessionId, messageId, rounds, toolCalls, trace}}  完成
 *     {type:'error',       data:'错误信息'}
 *
 * GET  /api/ai/chat?list=sessions   会话列表
 * GET  /api/ai/chat?sessionId=N     指定会话的消息记录
 * DELETE /api/ai/chat?sessionId=N   删除会话（含消息）
 */

import { NextRequest } from 'next/server';
import { getDb, initDatabase } from '@/lib/db/database';
import { getDBPath } from '@/lib/settings';
import { hasAiApiKey } from '@/lib/ai/client';
import { runAgent, type AgentEvent, type AgentRunResult } from '@/lib/ai/agent';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface SessionRow {
  id: number;
  community: string;
  city: string;
  title: string;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: number;
  session_id: number;
  role: string;
  content: string | null;
  tool_calls_json: string | null;
  created_at: string;
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    await initDatabase(getDBPath());
    const db = getDb(getDBPath());

    if (searchParams.get('list') === 'sessions') {
      const rows = db.prepare(
        `SELECT * FROM ai_chat_session ORDER BY updated_at DESC LIMIT 50`
      ).all() as SessionRow[];
      return Response.json({ success: true, data: rows });
    }

    const sessionId = parseInt(searchParams.get('sessionId') ?? '', 10);
    if (!sessionId) {
      return Response.json({ success: false, error: '缺少 sessionId 参数' }, { status: 400 });
    }
    const session = db.prepare(`SELECT * FROM ai_chat_session WHERE id = ?`).get(sessionId) as SessionRow | undefined;
    if (!session) {
      return Response.json({ success: false, error: '会话不存在' }, { status: 404 });
    }
    const messages = db.prepare(
      `SELECT id, session_id, role, content, tool_calls_json, created_at FROM ai_chat_message WHERE session_id = ? ORDER BY id`
    ).all(sessionId) as MessageRow[];
    return Response.json({ success: true, data: { session, messages } });
  } catch (e) {
    return Response.json({ success: false, error: String(e) }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const sessionId = parseInt(new URL(request.url).searchParams.get('sessionId') ?? '', 10);
    if (!sessionId) {
      return Response.json({ success: false, error: '缺少 sessionId 参数' }, { status: 400 });
    }
    await initDatabase(getDBPath());
    const db = getDb(getDBPath());
    db.prepare(`DELETE FROM ai_chat_message WHERE session_id = ?`).run(sessionId);
    db.prepare(`DELETE FROM ai_chat_session WHERE id = ?`).run(sessionId);
    return Response.json({ success: true });
  } catch (e) {
    return Response.json({ success: false, error: String(e) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const community = String(body.community ?? '').trim();
    const city = String(body.city ?? '').trim() || undefined;
    const message = String(body.message ?? '').trim();
    const sessionIdArg = parseInt(String(body.sessionId ?? ''), 10);

    if (!community) {
      return Response.json({ success: false, error: '请先选择小区名称' }, { status: 400 });
    }
    if (!message) {
      return Response.json({ success: false, error: '消息不能为空' }, { status: 400 });
    }
    if (message.length > 2000) {
      return Response.json({ success: false, error: '消息过长（上限 2000 字）' }, { status: 400 });
    }
    if (!hasAiApiKey()) {
      return Response.json(
        { success: false, error: '未配置 AI API Key，请先到「系统设置」填写后再使用' },
        { status: 400 }
      );
    }

    await initDatabase(getDBPath());
    const db = getDb(getDBPath());

    // 会话：复用或新建
    let sessionId: number;
    if (sessionIdArg) {
      const existing = db.prepare(`SELECT id, community FROM ai_chat_session WHERE id = ?`).get(sessionIdArg) as { id: number; community: string } | undefined;
      if (!existing) {
        return Response.json({ success: false, error: '会话不存在' }, { status: 404 });
      }
      sessionId = existing.id;
    } else {
      const title = message.slice(0, 30);
      const insert = db.prepare(
        `INSERT INTO ai_chat_session (community, city, title) VALUES (?, ?, ?)`
      ).run(community, city ?? '', title);
      sessionId = Number(insert.lastInsertRowid);
    }

    // 历史消息（本轮用户消息写入前的快照，assistant 行携带思考内容用于回传）
    const history = db.prepare(
      `SELECT role, content, tool_calls_json FROM ai_chat_message WHERE session_id = ? ORDER BY id`
    ).all(sessionId) as { role: string; content: string | null; tool_calls_json: string | null }[];

    db.prepare(`INSERT INTO ai_chat_message (session_id, role, content) VALUES (?, 'user', ?)`)
      .run(sessionId, message);

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        let closed = false;
        const send = (event: { type: string; data: unknown }) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          } catch {
            closed = true;
          }
        };

        send({ type: 'session', data: { sessionId } });

        const trace: AgentRunResult['trace'] = [];
        let finalContent = '';
        let reasoningContent = '';
        let aborted = false;

        try {
          const gen = runAgent(history, message, community, city, request.signal);
          let step = await gen.next();
          while (!step.done) {
            const ev = step.value as AgentEvent;
            switch (ev.type) {
              case 'tool_start':
                send({ type: 'tool_start', data: { name: ev.name, args: ev.args } });
                break;
              case 'tool_result':
                send({ type: 'tool_result', data: { name: ev.name, ok: ev.ok, summary: ev.text } });
                break;
              case 'delta':
                send({ type: 'delta', data: ev.text });
                if (ev.text) finalContent += ev.text;
                break;
              case 'reasoning':
                // 思考型模型的思考过程（流式转发给前端展示）
                send({ type: 'reasoning', data: ev.text ?? '' });
                break;
            }
            step = await gen.next();
          }
          finalContent = step.value.content || finalContent;
          reasoningContent = step.value.reasoningContent || reasoningContent;
          trace.push(...step.value.trace);
          send({
            type: 'finished',
            data: {
              rounds: step.value.rounds,
              toolCalls: step.value.toolCallsCount,
              trace,
              // 已消毒（剔除编造图片链接）的最终内容，前端以此覆盖流式累积内容
              content: step.value.content,
            },
          });
        } catch (e) {
          if (request.signal?.aborted) {
            aborted = true;
          } else {
            send({ type: 'error', data: String(e instanceof Error ? e.message : e) });
          }
        }

        // 落库：最终回答 + 工具轨迹（中断时保存已生成的部分）
        try {
          if (finalContent || trace.length > 0 || aborted) {
            const contentToSave = finalContent || (aborted ? '（用户中断了本次回答）' : '');
            // 思考型模型：思考内容存入 tool_calls_json，多轮重建上下文时回传（否则上游 400）
            const assistantMeta = reasoningContent ? JSON.stringify({ reasoning_content: reasoningContent }) : null;
            const insertMsg = db.prepare(
              `INSERT INTO ai_chat_message (session_id, role, content, tool_calls_json) VALUES (?, 'assistant', ?, ?)`
            ).run(sessionId, contentToSave, assistantMeta);
            if (trace.length > 0) {
              db.prepare(
                `INSERT INTO ai_chat_message (session_id, role, content, tool_calls_json) VALUES (?, 'tool', NULL, ?)`
              ).run(sessionId, JSON.stringify(trace));
            }
            db.prepare(`UPDATE ai_chat_session SET updated_at = strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime') WHERE id = ?`)
              .run(sessionId);
            send({
              type: 'saved',
              data: { sessionId, messageId: Number(insertMsg.lastInsertRowid) },
            });
          }
        } catch {
          // 落库失败不影响已发送内容
        }

        closed = true;
        controller.close();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  } catch (e) {
    return Response.json({ success: false, error: String(e) }, { status: 500 });
  }
}
