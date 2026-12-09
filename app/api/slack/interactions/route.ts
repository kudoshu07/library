import { NextResponse } from "next/server"
import {
  type SlackBlock,
  postSlackThreadReply,
  slackEscape,
  verifySlackSignature,
} from "@/lib/slack"
import {
  addDomainToBlocklist,
  banSubscriberById,
  deleteCommentById,
} from "@/lib/admin-actions"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type SlackUser = { id?: string; username?: string; name?: string }
type SlackAction = { action_id?: string; value?: string }
type SlackChannel = { id?: string }
type SlackMessage = { ts?: string; text?: string; blocks?: SlackBlock[] }
type SlackPayload = {
  type?: string
  response_url?: string
  user?: SlackUser
  channel?: SlackChannel
  message?: SlackMessage
  actions?: SlackAction[]
}

// OK押下済みの印。このブロックがあるメッセージでは BAN/ブロックリスト追加 を無効にする
const ACK_BLOCK_ID = "subscriber_acked"

function isAcked(message: SlackMessage | undefined): boolean {
  return (message?.blocks ?? []).some((b) => b.block_id === ACK_BLOCK_ID)
}

// 元メッセージのボタン行を「OK済み」表示に差し替える（誤タップ防止）
async function markAcked(payload: SlackPayload, actor: string): Promise<boolean> {
  const responseUrl = payload.response_url
  const blocks = payload.message?.blocks
  if (!responseUrl || !blocks) return false
  const nextBlocks: SlackBlock[] = [
    ...blocks.filter((b) => b.type !== "actions"),
    {
      type: "context",
      block_id: ACK_BLOCK_ID,
      elements: [{ type: "mrkdwn", text: `:white_check_mark: OK (by ${slackEscape(actor)})` }],
    },
  ]
  try {
    const res = await fetch(responseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        replace_original: true,
        text: payload.message?.text ?? "",
        blocks: nextBlocks,
      }),
    })
    if (!res.ok) {
      console.error("Slack response_url update failed", res.status, await res.text())
      return false
    }
    return true
  } catch (err) {
    console.error("Slack response_url update failed", err)
    return false
  }
}

function describeUser(user: SlackUser | undefined): string {
  if (!user) return "(unknown)"
  return user.username || user.name || user.id || "(unknown)"
}

export async function POST(req: Request) {
  const rawBody = await req.text()
  const timestamp = req.headers.get("x-slack-request-timestamp")
  const signature = req.headers.get("x-slack-signature")

  if (!timestamp || !signature) {
    return new NextResponse("missing signature headers", { status: 400 })
  }
  if (!verifySlackSignature({ rawBody, timestamp, signature })) {
    return new NextResponse("invalid signature", { status: 401 })
  }

  const params = new URLSearchParams(rawBody)
  const payloadStr = params.get("payload")
  if (!payloadStr) {
    return new NextResponse("missing payload", { status: 400 })
  }

  let payload: SlackPayload
  try {
    payload = JSON.parse(payloadStr) as SlackPayload
  } catch {
    return new NextResponse("invalid payload", { status: 400 })
  }

  if (payload.type !== "block_actions") {
    return NextResponse.json({ ok: true })
  }

  const action = payload.actions?.[0]
  const channelId = payload.channel?.id
  const threadTs = payload.message?.ts
  const actor = describeUser(payload.user)

  if (!action || !action.action_id || !channelId || !threadTs) {
    return NextResponse.json({ ok: true })
  }

  let parsedValue: Record<string, string> = {}
  if (action.value) {
    try {
      parsedValue = JSON.parse(action.value) as Record<string, string>
    } catch {
      parsedValue = {}
    }
  }

  if (action.action_id === "ack_subscriber") {
    if (!isAcked(payload.message)) {
      const ok = await markAcked(payload, actor)
      if (!ok) {
        await postSlackThreadReply({
          channel: channelId,
          threadTs,
          text: `:warning: OK の反映に失敗しました (by ${slackEscape(actor)})`,
        })
      }
    }
    return NextResponse.json({ ok: true })
  }

  if (
    (action.action_id === "ban_subscriber" || action.action_id === "block_email_domain") &&
    isAcked(payload.message)
  ) {
    // OK済みの通知では操作しない（古い画面に残ったボタンの誤タップ対策）
    return NextResponse.json({ ok: true })
  }

  let replyText: string

  switch (action.action_id) {
    case "ban_subscriber": {
      const subscriberId = parsedValue.subscriberId
      if (!subscriberId) {
        replyText = `:warning: BAN失敗: subscriberId 不明`
        break
      }
      const result = await banSubscriberById(subscriberId)
      if (result.ok) {
        const label = `${result.displayName ?? "(名無し)"} (${result.email})`
        replyText = `:no_entry: ${slackEscape(label)} をBANしました (by ${slackEscape(actor)})`
      } else {
        replyText = `:warning: BAN失敗: ${result.error} (by ${slackEscape(actor)})`
      }
      break
    }
    case "block_email_domain": {
      const domain = parsedValue.domain
      if (!domain) {
        replyText = `:warning: ブロックリスト追加失敗: domain 不明`
        break
      }
      const result = await addDomainToBlocklist({
        domain,
        reason: `slack:${actor}`,
      })
      if (result.ok) {
        replyText = `:no_good: ${slackEscape(result.domain)} をブロックリストに追加しました (by ${slackEscape(actor)})`
      } else {
        replyText = `:warning: ブロックリスト追加失敗: ${result.error} (by ${slackEscape(actor)})`
      }
      break
    }
    case "delete_comment": {
      const commentId = parsedValue.commentId
      if (!commentId) {
        replyText = `:warning: コメント削除失敗: commentId 不明`
        break
      }
      const result = await deleteCommentById(commentId)
      if (result.ok) {
        replyText = `:wastebasket: コメントを削除しました (${slackEscape(result.postId)}) (by ${slackEscape(actor)})`
      } else {
        replyText = `:warning: コメント削除失敗: ${result.error} (by ${slackEscape(actor)})`
      }
      break
    }
    default:
      replyText = `:question: 未対応のアクション: ${action.action_id}`
  }

  await postSlackThreadReply({ channel: channelId, threadTs, text: replyText })

  return NextResponse.json({ ok: true })
}
