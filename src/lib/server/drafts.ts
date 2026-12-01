import { error } from "@sveltejs/kit";
import type { PoolClient, Pool } from "pg";
import {
  contentSchema,
  mediaIds,
  hasContent,
  type Content,
  type Media,
  type Feedback,
} from "../contracts";
import { db, transaction } from "./db";
import { notify } from "./notifications";
import { token } from "./auth";
import { claimDraft, isPro } from "./plans";
import { sourcePost } from "./x-post";
import { X_SOURCE_UNAVAILABLE } from "../x-post";

export async function createDraft(
  id: string,
  userId: string,
  content: Content,
  relatedDraftId?: string,
) {
  const parsed = contentSchema.safeParse(content);
  if (!parsed.success) error(400, parsed.error.issues[0].message);
  content = parsed.data;
  await transaction(async (client) => {
    if (relatedDraftId) {
      const related = await ownedDraft(relatedDraftId, userId, client);
      if (
        !(
          await client.query(
            "SELECT id FROM drafts WHERE id=$1 AND owner_id=$2 FOR UPDATE",
            [relatedDraftId, userId],
          )
        ).rowCount
      )
        error(404, "Draft not found.");
      if ((related.content.platform ?? "x") === (content.platform ?? "x"))
        error(400, "Versions must be for different platforms.");
      if (
        (
          await client.query(
            "SELECT 1 FROM draft_versions WHERE x_draft_id=$1 OR linkedin_draft_id=$1",
            [relatedDraftId],
          )
        ).rowCount
      )
        error(409, "This post already has a version for that platform.");
    }
    await claimDraft(client, userId);
    await client.query(
      "INSERT INTO drafts(id,owner_id,content) VALUES($1,$2,$3)",
      [id, userId, JSON.stringify(content)],
    );
    if (relatedDraftId)
      await client.query(
        "INSERT INTO draft_versions(x_draft_id,linkedin_draft_id) VALUES($1,$2)",
        content.platform === "linkedin"
          ? [relatedDraftId, id]
          : [id, relatedDraftId],
      );
  });
}

export async function relatedDraft(id: string, userId: string) {
  return (
    (
      await db.query<{ id: string; platform: "x" | "linkedin" }>(
        `SELECT other.id,COALESCE(other.content->>'platform','x') AS platform
     FROM draft_versions v JOIN drafts self ON self.id=$1 AND self.owner_id=$2
     JOIN drafts other ON other.id=CASE WHEN v.x_draft_id=$1 THEN v.linkedin_draft_id ELSE v.x_draft_id END AND other.owner_id=$2
     WHERE v.x_draft_id=$1 OR v.linkedin_draft_id=$1`,
        [id, userId],
      )
    ).rows[0] ?? null
  );
}

export type Draft = {
  id: string;
  owner_id: string;
  content: Content;
  edit_version: number;
  share_token: string | null;
  friend_token: string | null;
  shared_revision: number | null;
  posted_at: Date | null;
  updated_at: Date;
};
export async function sharedDraft(shareToken: string, userId?: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(shareToken))
    error(404, "This review link is unavailable. It may have been revoked.");
  const row = (
    await db.query(
      `SELECT d.id,d.owner_id,d.shared_revision,r.content,(d.friend_token=$1) IS TRUE AS private,d.posted_at,
       CASE WHEN d.posted_at IS NOT NULL THEN COALESCE(
         'https://x.com/' || COALESCE(NULLIF(x.profile->>'username',''),'i/web') || '/status/' || p.post_id,
         CASE WHEN d.content->>'platform'='linkedin' THEN li.url ELSE l.url END) END AS posted_url
       FROM drafts d
       JOIN revisions r ON r.draft_id=d.id AND r.number=d.shared_revision
       LEFT JOIN x_publications p ON p.draft_id=d.id AND p.status='posted'
       LEFT JOIN posted_x_links l ON l.draft_id=d.id AND l.status='linked'
       LEFT JOIN posted_linkedin_links li ON li.draft_id=d.id
       LEFT JOIN x_accounts x ON x.user_id=d.owner_id
       WHERE d.share_token=$1 OR (d.friend_token=$1 AND
         (d.owner_id=$2 OR EXISTS (SELECT 1 FROM friend_reviews fr
          JOIN friendships f ON f.id=fr.friendship_id AND f.accepted_at IS NOT NULL
          WHERE fr.draft_id=d.id AND fr.recipient_id=$2)))`,
      [shareToken, userId ?? null],
    )
  ).rows[0];
  if (!row)
    error(404, "This review link is unavailable. It may have been revoked.");
  return {
    id: row.id as string,
    owner_id: row.owner_id as string,
    private: row.private as boolean,
    shared_revision: row.shared_revision as number,
    posted_at: row.posted_at as Date | null,
    posted_url: row.posted_url as string | null,
    content: contentSchema.parse(row.content),
  };
}
export async function ownedDraft(
  id: string,
  ownerId: string,
  client: Pool | PoolClient = db,
): Promise<Draft> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) error(404, "Draft not found.");
  const result = await client.query(
    "SELECT * FROM drafts WHERE id=$1 AND owner_id=$2",
    [id, ownerId],
  );
  if (!result.rows[0]) error(404, "Draft not found.");
  return result.rows[0];
}
export async function validateContent(
  raw: unknown,
  draftId: string,
  client: PoolClient,
) {
  const parsed = contentSchema.safeParse(raw);
  if (!parsed.success) error(400, parsed.error.issues[0].message);
  const ids = mediaIds(parsed.data);
  const result = await client.query(
    "SELECT id,mime FROM media WHERE draft_id=$1 AND id=ANY($2::uuid[])",
    [draftId, ids],
  );
  if (result.rowCount !== ids.length)
    error(400, "An attachment is unavailable. Upload it again.");
  for (const post of parsed.data.posts) {
    const items = result.rows.filter((m) => post.media.includes(m.id));
    if (items.some((m) => m.mime.startsWith("video/")) && items.length !== 1)
      error(400, "A video must be the only attachment on its post.");
    if (items.some((m) => m.mime === "image/gif") && items.length !== 1)
      error(400, "An animated GIF must be the only attachment on its post.");
    if (!post.thumbnail) continue;
    const thumbnail = result.rows.find((m) => m.id === post.thumbnail);
    if (!items.some((m) => m.mime.startsWith("video/")))
      error(400, "Add a video before choosing its thumbnail.");
    if (!thumbnail.mime.startsWith("image/") || thumbnail.mime === "image/gif")
      error(400, "Use a JPEG, PNG, WebP or AVIF image as the thumbnail.");
  }
  return parsed.data;
}
export async function saveDraft(
  id: string,
  userId: string,
  raw: unknown,
  version: number,
) {
  const parsedSource = contentSchema.safeParse(raw);
  const previous = version > 0 ? await ownedDraft(id, userId) : null;
  const sourceChanged =
    parsedSource.success &&
    (previous?.content.source?.kind !== parsedSource.data.source?.kind ||
      previous?.content.source?.url !== parsedSource.data.source?.url);
  if (version === 0 && parsedSource.success && parsedSource.data.source)
    error(400, "Create replies and quotes from an X post link.");
  if (sourceChanged && previous) {
    if (previous.edit_version !== version)
      error(409, "This draft changed. Reload before changing its type.");
    if (
      previous.posted_at ||
      (await db.query("SELECT 1 FROM x_publications WHERE draft_id=$1", [id]))
        .rowCount
    )
      error(409, "Draft type cannot change after publishing has started.");
  }
  if (sourceChanged && parsedSource.success && parsedSource.data.source) {
    if (!(await isPro(userId))) error(403, "Replies and quotes require Pro.");
    if (
      previous?.content.source?.url !== parsedSource.data.source.url &&
      !(await sourcePost(userId, parsedSource.data.source.url))
    )
      error(400, X_SOURCE_UNAVAILABLE);
  }
  return transaction(async (client) => {
    if (version === 0) {
      if (!/^[0-9a-f-]{36}$/i.test(id)) error(400, "Invalid draft ID.");
      const parsed = contentSchema.safeParse(raw);
      if (!parsed.success) error(400, parsed.error.issues[0].message);
      if (parsed.data.source)
        error(400, "Create replies and quotes from an X post link.");
      await claimDraft(client, userId);
      await client.query(
        `INSERT INTO drafts(id,owner_id,content,edit_version) VALUES($1,$2,$3,0)
         ON CONFLICT (id) DO NOTHING`,
        [id, userId, JSON.stringify(parsed.data)],
      );
    }
    // Serialize reference validation with media cleanup and draft deletion.
    await client.query(
      "SELECT id FROM drafts WHERE id=$1 AND owner_id=$2 FOR UPDATE",
      [id, userId],
    );
    const current = await ownedDraft(id, userId, client);
    if (
      sourceChanged &&
      (current.posted_at ||
        (
          await client.query("SELECT 1 FROM x_publications WHERE draft_id=$1", [
            id,
          ])
        ).rowCount)
    )
      error(409, "Draft type cannot change after publishing has started.");
    const content = await validateContent(raw, id, client);
    if ((content.platform ?? "x") !== (current.content.platform ?? "x"))
      error(400, "Create a separate version for another platform.");
    const profile = await client.query(
      "SELECT u.name,COALESCE(x.profile->>'username','') AS handle,u.avatar_id AS avatar FROM users u LEFT JOIN x_accounts x ON x.user_id=u.id WHERE u.id=$1",
      [userId],
    );
    content.author = profile.rows[0];
    const result = await client.query(
      "UPDATE drafts SET content=$1,edit_version=edit_version+1,updated_at=now() WHERE id=$2 AND owner_id=$3 AND edit_version=$4 RETURNING edit_version",
      [JSON.stringify(content), id, userId, version],
    );
    if (!result.rows[0])
      error(
        409,
        "This draft changed in another tab. Your edits are still here. Copy them before reloading.",
      );
    const draft = await ownedDraft(id, userId, client);
    let revision = draft.shared_revision;
    if (draft.share_token || draft.friend_token) {
      revision = await snapshotDraft(client, draft);
      await client.query("UPDATE drafts SET shared_revision=$1 WHERE id=$2", [
        revision,
        id,
      ]);
    }
    return {
      version: result.rows[0].edit_version as number,
      author: content.author,
      revision,
    };
  });
}

export async function snapshotDraft(client: PoolClient, draft: Draft) {
  const last = await client.query(
    "SELECT number,content FROM revisions WHERE draft_id=$1 ORDER BY number DESC LIMIT 1",
    [draft.id],
  );
  let number = last.rows[0]?.number ?? 0;
  if (
    !last.rows[0] ||
    JSON.stringify(last.rows[0].content) !== JSON.stringify(draft.content)
  ) {
    number++;
    await client.query(
      "INSERT INTO revisions(draft_id,number,content) VALUES($1,$2,$3)",
      [draft.id, number, JSON.stringify(draft.content)],
    );
  }
  return number;
}

// Pair-wide actions lock in stable order, including when opened from opposite versions.
export async function lockDraftVersions(
  client: PoolClient,
  id: string,
  userId: string,
) {
  await ownedDraft(id, userId, client);
  const result = await client.query<Draft>(
    `SELECT d.* FROM drafts d WHERE d.owner_id=$2 AND (d.id=$1 OR d.id IN (
      SELECT CASE WHEN x_draft_id=$1 THEN linkedin_draft_id ELSE x_draft_id END
      FROM draft_versions WHERE x_draft_id=$1 OR linkedin_draft_id=$1
    )) ORDER BY d.id FOR UPDATE`,
    [id, userId],
  );
  return result.rows;
}

export async function revokeSharing(
  id: string,
  userId: string,
  audience: "all" | "link" | "friends",
) {
  return transaction(async (client) => {
    const drafts = await lockDraftVersions(client, id, userId);
    const ids = drafts.map((draft) => draft.id);
    const changed = await client.query(
      `UPDATE drafts SET
       share_token=CASE WHEN $3 IN ('all','link') THEN NULL ELSE share_token END,
       friend_token=CASE WHEN $3 IN ('all','friends') THEN NULL ELSE friend_token END
       WHERE id=ANY($1::uuid[]) AND owner_id=$2
       RETURNING id,share_token IS NOT NULL OR friend_token IS NOT NULL AS shared`,
      [ids, userId, audience],
    );
    if (audience !== "link")
      await client.query(
        "DELETE FROM friend_reviews WHERE draft_id=ANY($1::uuid[])",
        [ids],
      );
    return { shared: changed.rows.find((draft) => draft.id === id)!.shared };
  });
}

export async function removeRecipient(
  id: string,
  userId: string,
  recipientId: string,
) {
  await transaction(async (client) => {
    const drafts = await lockDraftVersions(client, id, userId);
    await client.query(
      "DELETE FROM friend_reviews WHERE draft_id=ANY($1::uuid[]) AND recipient_id=$2",
      [drafts.map((draft) => draft.id), recipientId],
    );
  });
}

export async function publishDraft(
  id: string,
  userId: string,
  version: number,
) {
  return transaction(async (client) => {
    const drafts = await lockDraftVersions(client, id, userId);
    const draft = drafts.find((draft) => draft.id === id)!;
    if (draft.edit_version !== version)
      error(409, "The draft changed. Save your latest edits before sharing.");
    if (!hasContent(draft.content))
      error(400, "Write a post or add media before sharing.");
    let result!: { token: string; revision: number };
    for (const item of drafts.filter((item) => hasContent(item.content))) {
      const number = await snapshotDraft(client, item);
      const shareToken = item.share_token ?? token();
      await client.query(
        "UPDATE drafts SET share_token=$1,shared_revision=$2 WHERE id=$3",
        [shareToken, number, item.id],
      );
      if (item.id === id) result = { token: shareToken, revision: number };
    }
    return result;
  });
}
export async function shareWithFriend(
  id: string,
  userId: string,
  version: number,
  recipientId: string,
) {
  return transaction(async (client) => {
    const drafts = await lockDraftVersions(client, id, userId);
    const draft = drafts.find((draft) => draft.id === id)!;
    if (draft.edit_version !== version)
      error(409, "Save your latest edits before sharing.");
    if (!hasContent(draft.content))
      error(400, "Write a post or add media before sharing.");
    const friendship = (
      await client.query(
        `SELECT id FROM friendships WHERE accepted_at IS NOT NULL
      AND ((requester_id=$1 AND recipient_id=$2) OR (requester_id=$2 AND recipient_id=$1)) FOR SHARE`,
        [userId, recipientId],
      )
    ).rows[0];
    if (!friendship) error(400, "Choose an accepted friend.");
    let result!: { token: string; revision: number };
    let added = false;
    for (const item of drafts.filter((item) => hasContent(item.content))) {
      const revision = await snapshotDraft(client, item);
      const key = item.friend_token ?? token();
      await client.query(
        "UPDATE drafts SET friend_token=$1,shared_revision=$2 WHERE id=$3",
        [key, revision, item.id],
      );
      const invitation = await client.query(
        `INSERT INTO friend_reviews(draft_id,recipient_id,friendship_id) VALUES($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING draft_id`,
        [item.id, recipientId, friendship.id],
      );
      added ||= Boolean(invitation.rowCount);
      if (item.id === id) result = { token: key, revision };
    }
    if (added)
      await notify(client, {
        userId: recipientId,
        actorId: userId,
        kind: "shared_draft",
        draftId: id,
      });
    return result;
  });
}
export async function draftMedia(id: string): Promise<Media[]> {
  return (
    await db.query(
      "SELECT id,mime,bytes::float8,filename,width,height FROM media WHERE draft_id=$1 ORDER BY created_at",
      [id],
    )
  ).rows;
}
export async function draftComments(
  id: string,
  userId?: string,
  guestHash?: string,
): Promise<Feedback[]> {
  return (
    await db.query(
      `SELECT c.id,c.user_id,c.agent_name,c.revision,c.post_id,c.parent_id,c.thread_parent_id,c.media_id,c.media_time,COALESCE(u.name,c.name) AS name,
       u.avatar_id,COALESCE(x.profile->>'username','') AS handle,c.body,c.suggestion,c.quote,c.resolved,c.created_at,
       c.deleted_at,c.edited_at,c.edit_version,
       (c.deleted_at IS NULL AND (c.user_id=$2 OR (c.user_id IS NULL AND c.guest_hash=$3))) IS TRUE AS can_manage,
       EXISTS(SELECT 1 FROM notifications n WHERE n.comment_id=c.id AND n.user_id=$2 AND n.read_at IS NULL) AS unread_notification,
       COALESCE((SELECT jsonb_agg(reaction ORDER BY reaction.emoji) FROM (
         SELECT cr.emoji,count(*)::int AS count,bool_or(cr.user_id=$2 OR ($2::uuid IS NULL AND cr.user_id IS NULL AND cr.guest_hash=$3)) IS TRUE AS mine
         FROM comment_reactions cr WHERE cr.comment_id=c.id GROUP BY cr.emoji
       ) reaction),'[]'::jsonb) AS reactions,
       (SELECT p FROM jsonb_array_elements(r.content->'posts') p WHERE p->>'id'=c.post_id::text) AS original_post,
       r.content->'source' AS original_source
       FROM comments c LEFT JOIN users u ON u.id=c.user_id
       LEFT JOIN x_accounts x ON x.user_id=u.id
       JOIN revisions r ON r.draft_id=c.draft_id AND r.number=c.revision
       WHERE c.draft_id=$1 ORDER BY c.created_at DESC,c.id DESC`,
      [id, userId ?? null, guestHash ?? null],
    )
  ).rows.map((row) => ({
    ...row,
    created_at: row.created_at.toISOString(),
    deleted_at: row.deleted_at?.toISOString() ?? null,
    edited_at: row.edited_at?.toISOString() ?? null,
  }));
}
