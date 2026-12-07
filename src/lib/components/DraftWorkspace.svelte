<script lang="ts">
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Popover } from "bits-ui";
  import { getContext, onDestroy } from "svelte";
  import { page } from "$app/state";
  import { invalidateAll, replaceState } from "$app/navigation";
  import * as Tabs from "$lib/components/ui/tabs/index.js";
  import { enhance } from "$app/forms";
  import Icon from "$lib/components/Icon.svelte";
  import Brand from "$lib/components/Brand.svelte";
  import PostPreview from "$lib/components/PostPreview.svelte";
  import UserIdentity from "$lib/components/UserIdentity.svelte";
  import FriendControl from "$lib/components/FriendControl.svelte";
  import { relativeTime, xPostURLSchema } from "$lib/contracts";
  import { groupDraftVersions } from "$lib/draft-feed";
  import type { PageData, ActionData } from "../../routes/$types";
  let {
    data,
    form,
  }: { data: Extract<PageData, { landing: false }>; form?: ActionData } =
    $props();
  const navigation = getContext<{ reveal: () => void }>("mobile-navigation");
  let busy = $state(false);
  let createOpen = $state<string | null>(null);
  let clipboardURL = $state("");
  let pasteMessage = $state("");
  let pasteTimer: ReturnType<typeof setTimeout>;
  let clipboardRequest = 0;
  let createError = $state("");
  onDestroy(() => clearTimeout(pasteTimer));
  function pasteFailed(message: string) {
    clearTimeout(pasteTimer);
    pasteMessage = message;
    pasteTimer = setTimeout(() => (pasteMessage = ""), 2200);
  }
  function acceptLink(text: string, showError = true) {
    ++clipboardRequest;
    const parsed = xPostURLSchema.safeParse(text);
    clipboardURL = parsed.success ? parsed.data : "";
    createError = "";
    clearTimeout(pasteTimer);
    pasteMessage = "";
    if (!parsed.success && showError) pasteFailed("No X link copied");
  }
  async function readClipboard(automatic = false) {
    const request = ++clipboardRequest;
    try {
      if (automatic) {
        const permission = await navigator.permissions.query({
          name: "clipboard-read" as PermissionName,
        });
        if (
          permission.state !== "granted" ||
          request !== clipboardRequest ||
          !createOpen ||
          !document.hasFocus()
        )
          return;
      }
      const text = await navigator.clipboard.readText();
      if (request !== clipboardRequest || !createOpen) return;
      acceptLink(text, !automatic);
    } catch {
      if (automatic || request !== clipboardRequest || !createOpen) return;
      pasteFailed("Couldn’t paste link");
    }
  }
  function openCreation(open: boolean, location: string) {
    createOpen = open ? location : null;
    ++clipboardRequest;
    clearTimeout(pasteTimer);
    if (open) {
      clipboardURL = "";
      pasteMessage = "";
      createError = "";
      void readClipboard(true);
    }
  }
  let draftList = $state<HTMLDivElement>();
  let scrollY = $state(0);
  let endRequiresScroll = $state(false);
  $effect(() => {
    const list = draftList;
    if (!list) return;
    const navigation = document.querySelector<HTMLElement>(".app-navigation");
    const measure = () => {
      const bottomBar =
        navigation && getComputedStyle(navigation).flexDirection === "row"
          ? navigation.getBoundingClientRect().height
          : 0;
      endRequiresScroll =
        list.getBoundingClientRect().bottom + window.scrollY >
        window.innerHeight - bottomBar + 1;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    if (navigation) observer.observe(navigation);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  });
  // Pull down from the top of the feed to reload it in place, like a native app.
  const pullThreshold = 64;
  let pull = $state(0);
  let pulling = $state(false);
  let refreshing = $state(false);
  $effect(() => {
    let start: { x: number; y: number } | null = null;
    function touchStart(event: TouchEvent) {
      start =
        !refreshing &&
        event.touches.length === 1 &&
        window.scrollY <= 0 &&
        !document.querySelector('dialog[open], [data-state="open"]')
          ? { x: event.touches[0].clientX, y: event.touches[0].clientY }
          : null;
    }
    function touchMove(event: TouchEvent) {
      if (!start) return;
      if (event.touches.length !== 1) return touchCancel();
      const dx = event.touches[0].clientX - start.x;
      const dy = event.touches[0].clientY - start.y;
      if (!pulling) {
        // Decide on the first movement, while the browser still lets us claim it.
        if (dy <= 0 || dy < Math.abs(dx) || window.scrollY > 0) {
          start = null;
          return;
        }
        pulling = true;
      }
      // Replaces the browser's own pull-to-refresh and top rubber-banding.
      if (event.cancelable) event.preventDefault();
      pull = 128 * (1 - Math.exp(-Math.max(0, dy) / 205));
    }
    async function touchEnd() {
      start = null;
      if (!pulling) return;
      pulling = false;
      if (pull < pullThreshold) {
        pull = 0;
        return;
      }
      refreshing = true;
      pull = 48;
      try {
        await Promise.all([
          invalidateAll(),
          new Promise((resolve) => setTimeout(resolve, 500)),
        ]);
      } finally {
        refreshing = false;
        pull = 0;
      }
    }
    function touchCancel() {
      start = null;
      if (!pulling) return;
      pulling = false;
      pull = 0;
    }
    window.addEventListener("touchstart", touchStart, { passive: true });
    window.addEventListener("touchmove", touchMove, { passive: false });
    window.addEventListener("touchend", touchEnd);
    window.addEventListener("touchcancel", touchCancel);
    return () => {
      window.removeEventListener("touchstart", touchStart);
      window.removeEventListener("touchmove", touchMove);
      window.removeEventListener("touchend", touchEnd);
      window.removeEventListener("touchcancel", touchCancel);
    };
  });
  let query = $state("");
  let filter = $state(
    ["review", "done"].includes(page.url.searchParams.get("tab") ?? "")
      ? page.url.searchParams.get("tab")!
      : "drafts",
  );
  const search = $derived(query.trim().toLocaleLowerCase());
  const recentFeedback = $derived(data.comments.slice(0, 5));
  const filters = [
    { value: "drafts", label: "Drafts", icon: "drafts" },
    { value: "review", label: "To review", icon: "review" },
    { value: "done", label: "Done", icon: "done" },
  ];
  const activeDrafts = $derived(
    groupDraftVersions(data.drafts.filter((d) => !d.posted_at)),
  );
  const postedDrafts = $derived(
    groupDraftVersions(data.drafts.filter((d) => d.posted_at)),
  );
  const reviews = $derived(data.reviews.map((r) => ({ ...r, versions: [r] })));
  const counts = $derived({
    drafts: activeDrafts.length,
    review: data.reviews.filter((r) => !r.completed_at && !r.posted_at).length,
  });
  const visible = $derived(
    (filter === "review"
      ? reviews.filter((r) => !r.completed_at && !r.posted_at)
      : filter === "done"
        ? [
            ...postedDrafts,
            ...reviews.filter((r) => r.completed_at || r.posted_at),
          ].sort((a, b) =>
            (b.posted_at ?? b.completed_at!).localeCompare(
              a.posted_at ?? a.completed_at!,
            ),
          )
        : activeDrafts
    ).filter((draft) =>
      draft.versions.some((version) =>
        version.content.posts.some((post) =>
          post.text.toLocaleLowerCase().includes(search),
        ),
      ),
    ),
  );
</script>

<svelte:window
  bind:scrollY
  onpaste={(event) => {
    if (!createOpen || busy || event.defaultPrevented) return;
    if (
      event.target instanceof Element &&
      event.target.closest('input, textarea, [contenteditable="true"]')
    )
      return;
    event.preventDefault();
    acceptLink(event.clipboardData?.getData("text/plain") || "");
  }}
/>

{#snippet newPost(
  label = "New post",
  secondary = false,
  options = false,
  location = "primary",
)}
  <div class="share-actions">
    {#if location !== "floating"}
      <form
        method="POST"
        action="?/create"
        use:enhance={() => {
          busy = true;
          return async ({ update }) => {
            await update();
            busy = false;
          };
        }}
      >
        <Button
          type="submit"
          variant={secondary ? "outline" : "default"}
          aria-label={location === "floating" ? "New post" : undefined}
          disabled={busy}
          ><Icon
            name="plus"
            size={location === "floating" ? 28 : 16}
          />{#if location !== "floating"}{busy
              ? "Opening…"
              : label === "New post"
                ? "New X post"
                : label}{/if}</Button
        >
      </form>
    {/if}
    {#if options}<Popover.Root
        open={createOpen === location}
        onOpenChange={(open) => openCreation(open, location)}
      >
        <Popover.Trigger
          >{#snippet child({ props })}
            <Button
              {...props}
              variant={secondary ? "outline" : "default"}
              disabled={busy}
              class={location === "floating"
                ? "floating-trigger"
                : "share-toggle"}
              aria-label={location === "floating"
                ? "New post"
                : "New post options"}
              ><Icon
                name={location === "floating" ? "plus" : "down"}
                size={location === "floating" ? 28 : 15}
              /></Button
            >
          {/snippet}</Popover.Trigger
        >
        <Popover.Content
          class="share-menu create-menu"
          sideOffset={8}
          align="end"
          role="dialog"
          aria-label="New post actions"
        >
          <form
            method="POST"
            action="?/create"
            use:enhance={() => {
              busy = true;
              return async ({ update }) => {
                await update();
                busy = false;
                createOpen = null;
              };
            }}
          >
            <input type="hidden" name="platform" value="linkedin" />
            <Button type="submit" variant="ghost" disabled={busy}
              ><Icon name="linkedin" size={18} />New LinkedIn post</Button
            >
          </form>
          {#if data.xSourcesEnabled}
            {#if clipboardURL}
              <div class="clipboard-source">
                <strong>From X</strong>
                <p>
                  <Icon name="link" size={16} /><span
                    >{clipboardURL.replace("https://", "")}</span
                  >
                </p>
              </div>
              {#each ["reply", "quote"] as sourceKind}
                <form
                  method="POST"
                  action="?/create"
                  use:enhance={() => {
                    busy = true;
                    createError = "";
                    return async ({ result, update }) => {
                      busy = false;
                      if (
                        result.type === "failure" ||
                        result.type === "error"
                      ) {
                        createError =
                          result.type === "failure"
                            ? (result.data?.error as string) ||
                              "Couldn’t create your post. Try again."
                            : "Couldn’t create your post. Try again.";
                      } else {
                        createOpen = null;
                        await update();
                      }
                    };
                  }}
                >
                  <input type="hidden" name="kind" value={sourceKind} />
                  <input type="hidden" name="url" value={clipboardURL} />
                  <Button variant="ghost" type="submit" disabled={busy}>
                    <Icon name={sourceKind} size={18} />{sourceKind === "reply"
                      ? "New reply"
                      : "New quote"}
                  </Button>
                </form>
              {/each}
              {#if createError}<p class="clipboard-error" role="alert">
                  {createError}
                </p>{/if}
            {:else}
              <Button
                variant="ghost"
                onclick={() => readClipboard()}
                aria-label={pasteMessage || "Paste to reply or quote"}
              >
                <Icon name="copy" size={18} />
                <span class="paste-label">
                  <span class:paste-hidden={!!pasteMessage}
                    >Paste to reply or quote</span
                  >
                  <span
                    class="paste-message"
                    class:paste-hidden={!pasteMessage}
                    aria-hidden="true">{pasteMessage}</span
                  >
                </span>
              </Button>
              <span class="sr-only" role="status">{pasteMessage}</span>
              <div class="creation-divider"></div>
              <form
                method="POST"
                action="?/create"
                use:enhance={() => {
                  busy = true;
                  return async ({ update }) => {
                    await update();
                    busy = false;
                    createOpen = null;
                  };
                }}
              >
                <Button type="submit" variant="ghost" disabled={busy}
                  ><Icon name="x" size={16} />New X post</Button
                >
              </form>
            {/if}
          {:else}
            <form method="POST" action="?/create" use:enhance>
              <Button type="submit" variant="ghost" disabled={busy}
                ><Icon name="x" size={18} />New X post</Button
              >
            </form>
          {/if}
        </Popover.Content>
      </Popover.Root>{/if}
  </div>
{/snippet}

<Tabs.Root
  bind:value={filter}
  class="contents"
  onValueChange={(value) => {
    const url = new URL(page.url.href);
    if (value === "drafts") url.searchParams.delete("tab");
    else url.searchParams.set("tab", value);
    replaceState(url, page.state);
  }}
>
  <main
    class="drafts-page"
    class:pulled={pull > 0}
    class:pulling
    style:--pull-distance="{pull}px"
    aria-label="Drafts"
    aria-busy={refreshing}
  >
    <div
      class="pull-refresh"
      class:armed={pull >= pullThreshold || refreshing}
      class:refreshing
      aria-hidden="true"
    >
      <span
        style:opacity={Math.min(1, pull / 40)}
        style:rotate={refreshing ? null : `${(pull / pullThreshold) * 270}deg`}
        ><Icon name="refresh" size={22} /></span
      >
    </div>
    <div class="feed-toolbar" onfocusin={() => navigation.reveal()}>
      <div class="drafts-filters">
        <Tabs.List
          variant="line"
          class="w-full h-11 p-0 gap-0"
          aria-label="Draft queues"
        >
          {#each filters as item}
            <Tabs.Trigger
              value={item.value}
              aria-label={item.value === "done"
                ? item.label
                : `${item.label} ${counts[item.value as keyof typeof counts]}`}
              ><Icon
                name={item.icon}
                size={18}
              />{item.label}{#if item.value !== "done"}<span class="queue-count"
                  >{counts[item.value as keyof typeof counts]}</span
                >{/if}</Tabs.Trigger
            >
          {/each}
        </Tabs.List>
      </div>
    </div>
    <div class="draft-search">
      <Icon name="search" size={18} />
      <Input
        type="search"
        aria-label="Search posts"
        placeholder="Search posts"
        bind:value={query}
      />
    </div>
    <div class="drafts-actions">
      {@render newPost("New post", false, true)}
      {#if form?.error}<p role="alert" class="action-error">
          {form.error}
        </p>{/if}
    </div>
    <div class="floating-create">
      {@render newPost("New post", false, true, "floating")}
      {#if form?.error}<p role="alert" class="action-error">
          {form.error}
        </p>{/if}
    </div>
    <Tabs.Content value={filter} class="contents">
      <section class="drafts-column" aria-label="Draft feed">
        {#if !data.drafts.length && !data.reviews.length && filter === "drafts"}
          <div class="empty">
            <div class="empty-mascot"><Brand markOnly decorative /></div>
            <h2>Start something worth sharing.</h2>
            <p>Nothing to peek at. Yet. Let’s change that.</p>
            {@render newPost("Write your first post", false, true, "empty")}
          </div>
        {:else}
          <div class="draft-feed" aria-label="Drafts" bind:this={draftList}>
            {#each visible as draft (draft.id)}
              {@const href = draft.token
                ? `/r/${draft.token}`
                : `/drafts/${draft.id}`}
              <article class="draft-entry" aria-label="Draft preview">
                <a
                  class="draft-open"
                  {href}
                  onclick={(event) => {
                    if ((event.target as Element).closest("video"))
                      event.preventDefault();
                  }}
                  aria-label={`${draft.token ? "Review post" : "Open draft"}: ${draft.content.posts[0].text.slice(0, 80) || "Untitled draft"}`}
                >
                  <PostPreview
                    content={{
                      ...draft.content,
                      posts: [draft.content.posts[0]],
                    }}
                    media={data.media}
                    token={draft.token ?? undefined}
                    timeline
                    updatedAt={draft.updated_at}
                  />
                  {#if !draft.content.posts[0].text && !draft.content.posts[0].media.length}<p
                      class="draft-placeholder"
                    >
                      No text yet
                    </p>{/if}
                </a>
                <div class="draft-meta">
                  {#if draft.versions.length > 1}
                    <div
                      class="platform-versions"
                      aria-label="X and LinkedIn versions"
                    >
                      {#each draft.versions as version (version.id)}
                        <Button
                          variant="ghost"
                          class="version-link"
                          href={`/drafts/${version.id}`}
                          aria-label={version.content.platform === "linkedin"
                            ? "Open LinkedIn version"
                            : "Open X version"}
                          title={version.content.platform === "linkedin"
                            ? "Open LinkedIn version"
                            : "Open X version"}
                        >
                          <Icon
                            name={version.content.platform === "linkedin"
                              ? "linkedin"
                              : "x"}
                            size={18}
                          />
                        </Button>
                      {/each}
                    </div>
                  {:else}
                    <span
                      class="platform-label"
                      aria-label={draft.content.platform === "linkedin"
                        ? "LinkedIn post"
                        : "X post"}
                      title={draft.content.platform === "linkedin"
                        ? "LinkedIn post"
                        : "X post"}
                    >
                      <Icon
                        name={draft.content.platform === "linkedin"
                          ? "linkedin"
                          : "x"}
                        size={18}
                      />
                    </span>
                  {/if}
                  <Button
                    variant="ghost"
                    class="draft-stat stat-thread"
                    {href}
                    aria-label={`${draft.content.posts.length} ${draft.content.posts.length === 1 ? "post" : "posts"} in thread`}
                  >
                    <span class="stat-icon"
                      ><Icon name="thread" size={20} /></span
                    >{draft.content.posts.length}
                    <span class="stat-tooltip" role="tooltip"
                      >{draft.content.posts.length === 1
                        ? "Post"
                        : "Thread"}</span
                    >
                  </Button>
                  <Button
                    variant="ghost"
                    class="draft-stat stat-feedback"
                    href={`${href}#feedback`}
                    aria-label={`${draft.feedback} ${draft.feedback === 1 ? "comment" : "comments"}`}
                  >
                    <span class="stat-icon"
                      ><Icon name="comment" size={20} /></span
                    >{draft.feedback}
                    <span class="stat-tooltip" role="tooltip">Feedback</span>
                  </Button>
                  <Button
                    variant="ghost"
                    class="draft-stat stat-sharing"
                    {href}
                    aria-label={draft.shared
                      ? "Shared for review"
                      : "Only you — not shared"}
                  >
                    <span class="stat-icon"
                      ><Icon
                        name={draft.shared ? "link" : "lock"}
                        size={20}
                      /></span
                    >
                    <span class="stat-tooltip" role="tooltip"
                      >{draft.shared ? "Shared" : "Only you"}</span
                    >
                  </Button>
                  {#if draft.posted_at || draft.completed_at}<span
                      class="queue-status"
                      ><Icon name="done" size={16} />{draft.posted_at
                        ? "Posted"
                        : "Reviewed"}</span
                    >{/if}
                </div>
              </article>
            {:else}
              <div class="empty">
                <div class="empty-mascot"><Brand markOnly decorative /></div>
                <h2>
                  {search
                    ? "Not a peep."
                    : filter === "done"
                      ? "Good things take a little work."
                      : "All clear."}
                </h2>
                <p>
                  {search
                    ? "No posts match that search."
                    : filter === "review"
                      ? "No posts waiting for your feedback."
                      : filter === "done"
                        ? "Posted drafts and finished reviews will land here."
                        : "Nothing left to post. Make room for your next idea."}
                </p>
                <div class="empty-actions">
                  {#if search}
                    <Button
                      variant="outline"
                      onclick={() => {
                        query = "";
                        filter = "drafts";
                      }}>Clear search and filters</Button
                    >
                  {/if}
                  {@render newPost("New post", true)}
                </div>
              </div>
            {/each}
          </div>
          {#if visible.length && endRequiresScroll && scrollY > 0}
            <div class="feed-end" role="group" aria-label="End of drafts">
              <div class="empty-actions">
                <Button
                  variant="ghost"
                  onclick={() =>
                    window.scrollTo({
                      top: 0,
                      behavior: matchMedia("(prefers-reduced-motion: reduce)")
                        .matches
                        ? "instant"
                        : "smooth",
                    })}
                >
                  <Icon name="up" size={16} />Back to top
                </Button>
                {@render newPost("New post", true, true, "end")}
              </div>
            </div>
          {/if}
        {/if}
      </section>
    </Tabs.Content>
    <aside class="recent-feedback" aria-label="Recent feedback">
      <h2>Recent feedback</h2>
      {#each recentFeedback as comment (comment.id)}
        {@render feedbackEntry(comment)}
      {:else}
        <p class="feedback-empty">A second pair of eyes will show up here.</p>
      {/each}
    </aside>
  </main>
</Tabs.Root>

{#snippet feedbackEntry(comment: (typeof data.comments)[number])}
  {@const draft = data.drafts.find((draft) => draft.id === comment.draft_id)!}
  <article class="feedback-entry" aria-label={`Feedback from ${comment.name}`}>
    <div class="feedback-content">
      <UserIdentity
        name={comment.name}
        handle={comment.handle}
        avatarId={comment.avatar_id}
        userId={comment.user_id}
        compact
      >
        <time datetime={comment.created_at}
          >{relativeTime(comment.created_at)}</time
        >
        {#if comment.agent_name}<span
            class="small muted agent-attribution"
            title="Sent by an agent on this user’s behalf. App-provided name."
            >via {comment.agent_name}</span
          >{/if}
        {#if comment.user_id}<FriendControl
            userId={comment.user_id}
            name={comment.name}
            draftId={comment.draft_id}
            inline
          />{/if}
      </UserIdentity>
      <a
        class="feedback-link"
        href={`/drafts/${comment.draft_id}#feedback-${comment.id}`}
        aria-label={`Open feedback from ${comment.name}: ${comment.body.slice(0, 80)}`}
      >
        <p class="feedback-body">{comment.body}</p>
        <p class="feedback-draft">
          {draft.content.posts[0].text || "Untitled draft"}
        </p>
        {#if draft.shared_revision && comment.revision !== draft.shared_revision}
          <span class="feedback-status">Draft edited since this comment</span>
        {/if}
      </a>
    </div>
  </article>
{/snippet}

<style>
  .queue-count {
    color: var(--muted-foreground);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .queue-status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-left: auto;
    color: var(--muted-foreground);
    font-size: 12px;
  }
  :global(.create-menu) {
    width: min(320px, calc(100vw - 32px));
    max-height: min(520px, calc(100dvh - 100px));
    overflow-y: auto;
  }
  :global(.create-menu [data-slot="button"]) {
    min-height: 44px;
  }
  .clipboard-source {
    min-width: 0;
    padding: 8px;
  }
  .paste-label {
    display: grid;
    text-align: left;
  }
  .paste-label span {
    grid-area: 1 / 1;
    transition: opacity 220ms ease;
  }
  .paste-message {
    color: var(--danger);
  }
  .paste-hidden {
    opacity: 0;
  }
  @media (prefers-reduced-motion: reduce) {
    .paste-label span {
      transition: none;
    }
  }
  .clipboard-source p {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted-foreground);
    font-size: 13px;
    margin: 8px 0 0;
  }
  .clipboard-source span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .creation-divider {
    border-top: 1px solid var(--border);
    margin: 4px 0;
  }
  .clipboard-error {
    color: var(--danger);
    font-size: 13px;
    padding: 4px 8px;
    margin: 0;
  }
  .feed-toolbar {
    display: contents;
  }
  .floating-create {
    display: none;
  }
  .drafts-page {
    width: 100%;
    display: grid;
    grid-template-columns: minmax(0, 600px) minmax(0, 1fr);
    grid-template-areas: "tabs search" "feed create" "feed feedback";
    grid-template-rows: 44px auto 1fr;
    gap: 0 24px;
    margin: 0 auto;
    min-height: 100dvh;
    position: relative;
  }
  .pull-refresh {
    position: absolute;
    top: 44px;
    left: 0;
    right: 0;
    height: var(--pull-distance);
    display: grid;
    place-items: center;
    overflow: hidden;
    pointer-events: none;
    color: var(--muted-foreground);
  }
  .pull-refresh.armed {
    color: var(--primary);
  }
  .pull-refresh span {
    display: grid;
    transition: color 120ms ease;
  }
  .pull-refresh.refreshing span {
    animation: pull-refresh-spin 700ms linear infinite;
  }
  @keyframes pull-refresh-spin {
    to {
      transform: rotate(360deg);
    }
  }
  .drafts-page:not(.pulling) .pull-refresh,
  .drafts-page:not(.pulling) .draft-search,
  .drafts-page:not(.pulling) .drafts-actions,
  .drafts-page:not(.pulling) .drafts-column,
  .drafts-page:not(.pulling) .recent-feedback {
    transition:
      height 260ms cubic-bezier(0.2, 0.8, 0.2, 1),
      transform 260ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .drafts-page:not(.pulling) .pull-refresh span {
    transition:
      color 120ms ease,
      opacity 200ms ease;
  }
  /* Only transform while pulled so popovers keep the viewport as their containing block. */
  .pulled .draft-search,
  .pulled .drafts-actions,
  .pulled .drafts-column,
  .pulled .recent-feedback {
    transform: translate3d(0, var(--pull-distance), 0);
  }
  .drafts-column {
    grid-area: feed;
    min-width: 0;
    border-inline: 1px solid var(--post-border);
  }
  .drafts-actions {
    grid-area: create;
    position: sticky;
    top: 0;
    align-self: start;
    z-index: 10;
    background: var(--background);
    padding: 12px 0;
  }
  .drafts-actions .share-actions {
    width: 100%;
  }
  .drafts-actions form {
    flex: 1;
  }
  .drafts-actions form :global(button) {
    width: 100%;
    min-height: 44px;
  }
  .drafts-actions :global(.share-toggle) {
    min-height: 44px;
  }
  .draft-search > :global(svg) {
    position: absolute;
    left: 14px;
    top: 17px;
    color: var(--muted-foreground);
    pointer-events: none;
  }
  .draft-search {
    position: relative;
    grid-area: search;
    padding-top: 8px;
  }
  .draft-search :global(input) {
    border-radius: 999px;
    padding-left: 40px;
    min-height: 36px;
    height: 36px;
  }
  .recent-feedback {
    grid-area: feedback;
    align-self: start;
    margin-bottom: 32px;
    border: 1px solid var(--border);
    border-radius: 16px;
    overflow: hidden;
  }
  .recent-feedback h2 {
    margin: 0;
    padding: 16px;
    font-size: 20px;
  }
  .feedback-entry {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 16px;
    color: var(--foreground);
    transition: background 120ms;
  }
  .feedback-content {
    min-width: 0;
    flex: 1;
  }
  .feedback-entry + .feedback-entry {
    border-top: 1px solid var(--border);
  }
  .feedback-entry:hover {
    background: var(--secondary);
  }
  .feedback-link::after {
    content: "";
    position: absolute;
    inset: 0;
  }
  .feedback-entry:focus-within {
    outline: 2px solid var(--primary);
    outline-offset: -2px;
  }
  .feedback-body,
  .feedback-draft {
    margin: 8px 0 0;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .feedback-body {
    font-size: 14px;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    white-space: pre-wrap;
  }
  .feedback-draft {
    padding-left: 10px;
    border-left: 2px solid var(--border);
    font-size: 13px;
    color: var(--muted-foreground);
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .feedback-status {
    display: block;
    margin-top: 8px;
    font-size: 12px;
    color: var(--muted-foreground);
  }
  .feedback-empty {
    border: 0;
    border-radius: 0;
    text-align: left;
    margin: 0;
    padding: 0 16px 20px;
    color: var(--muted-foreground);
    font-size: 14px;
  }
  .drafts-column .empty {
    border: 0;
    border-radius: 0;
    margin: 0;
    padding: 72px 24px;
    background: transparent;
  }
  .empty-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 12px;
  }
  .feed-end {
    padding: 32px 24px;
    text-align: center;
  }
  .empty-mascot {
    margin: 0 auto 24px;
    width: 88px;
  }
  .empty-mascot :global(svg) {
    width: 88px;
    height: auto;
  }
  .empty h2 {
    margin: 0;
    font-size: 24px;
    letter-spacing: -0.6px;
  }
  .empty p {
    max-width: 300px;
    margin: 12px auto 28px;
    color: var(--muted-foreground);
    font-size: 15px;
  }
  .drafts-filters {
    grid-area: tabs;
    display: flex;
    border: 1px solid var(--post-border);
    border-top: 0;
    gap: 0;
  }
  .drafts-filters :global(button) {
    flex: 1;
    height: 100%;
    border-radius: 0;
    border-bottom: 2px solid transparent;
    padding: 8px 10px;
    min-height: 44px;
    color: var(--muted-foreground);
    transition:
      color 120ms,
      background-color 120ms,
      border-color 120ms;
  }
  .drafts-filters :global(button[aria-pressed="true"]),
  .drafts-filters :global(button[data-state="active"]) {
    color: var(--foreground);
    border-bottom-color: var(--primary);
    box-shadow: none;
  }
  .draft-feed {
    background: transparent;
  }
  .draft-entry {
    display: block;
    color: var(--post-foreground);
    border-bottom: 1px solid var(--post-border);
  }
  .draft-open {
    display: block;
  }
  .draft-open:hover {
    color: var(--post-foreground);
  }
  .draft-open:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: -2px;
  }
  .draft-entry :global(.post-text) {
    display: -webkit-box;
    -webkit-line-clamp: 6;
    line-clamp: 6;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .draft-entry :global(.post-link) {
    color: var(--x-blue);
  }
  .draft-meta {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin: 0 16px 0 68px;
    padding-bottom: 8px;
  }
  .platform-label {
    display: inline-flex;
    align-items: center;
    color: var(--muted-foreground);
  }
  .platform-versions {
    display: flex;
    align-items: center;
  }
  .platform-versions :global(.version-link) {
    width: 40px;
    height: 44px;
    padding: 0;
    color: var(--muted-foreground);
  }
  .draft-meta :global(.draft-stat) {
    --stat-color: var(--x-blue);
    position: relative;
    height: 44px;
    padding: 0 8px 0 0;
    gap: 2px;
    color: var(--post-muted);
    font-size: 13px;
    background: transparent;
    transition: color 150ms;
  }
  .draft-meta :global(.stat-feedback) {
    --stat-color: light-dark(#b81b68, #f91880);
  }
  .draft-meta :global(.stat-sharing) {
    --stat-color: light-dark(#08794f, #00ba7c);
  }
  .draft-meta :global(.draft-stat:is(:hover, :focus-visible)) {
    color: var(--stat-color);
    background: transparent;
  }
  .stat-icon {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    transition: background-color 150ms;
  }
  .draft-meta :global(.draft-stat:is(:hover, :focus-visible) .stat-icon) {
    background: color-mix(in srgb, var(--stat-color) 12%, transparent);
  }
  .stat-tooltip {
    position: absolute;
    top: calc(100% - 1px);
    left: 50%;
    transform: translateX(-50%);
    z-index: 20;
    pointer-events: none;
    padding: 3px 7px;
    border-radius: 4px;
    background: #495560;
    color: #fff;
    font-size: 11px;
    line-height: 16px;
    white-space: nowrap;
    visibility: hidden;
    opacity: 0;
    transition:
      opacity 120ms,
      visibility 120ms;
  }
  .draft-meta :global(.draft-stat:is(:hover, :focus-visible) .stat-tooltip) {
    visibility: visible;
    opacity: 1;
    transition-delay: 180ms;
  }
  .draft-placeholder {
    margin: 0 16px 14px 68px;
    font-size: 13px;
    color: var(--post-subtle);
  }
  @media (max-width: 1000px) {
    .drafts-page {
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas: "tabs" "search" "create" "feed" "feedback";
      grid-template-rows: 44px auto auto 1fr auto;
    }
    .draft-search {
      padding: 12px 16px;
      border-inline: 1px solid var(--post-border);
    }
    .draft-search > :global(svg) {
      left: 30px;
      top: 23px;
    }
    .draft-search :global(input) {
      min-height: 40px;
      height: 40px;
    }
    .drafts-actions {
      top: 0;
      padding: 0 16px 12px;
      border-inline: 1px solid var(--post-border);
      border-bottom: 1px solid var(--post-border);
    }
    .recent-feedback {
      margin: 24px 16px;
    }
  }
  @media (max-width: 600px) {
    .drafts-page {
      min-height: calc(
        100dvh - 100px - var(--mobile-nav-inset) -
          env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)
      );
      padding-top: 44px;
      grid-template-areas: "search" "feed";
      grid-template-rows: auto 1fr;
    }
    .feed-toolbar {
      display: block;
      position: fixed;
      left: 0;
      right: 0;
      top: calc(52px + env(safe-area-inset-top, 0px));
      z-index: 25;
      background: var(--background);
      transform: translate3d(0, calc(-1 * var(--mobile-chrome-offset)), 0);
      will-change: transform;
    }
    .drafts-filters {
      height: 44px;
    }
    .draft-search {
      height: 60px;
      padding-block: 9px 10px;
      border-bottom: 1px solid var(--border);
    }
    .draft-search > :global(svg) {
      top: 21px;
    }
    .drafts-actions,
    .recent-feedback {
      display: none;
    }
    .floating-create {
      display: block;
      position: fixed;
      right: 20px;
      bottom: calc(60px + var(--mobile-nav-inset));
      z-index: 35;
      transform: translate3d(0, calc(var(--mobile-chrome-progress) * 48px), 0);
      will-change: transform;
    }
    .floating-create .action-error {
      position: absolute;
      right: 0;
      bottom: 100%;
      width: min(280px, calc(100vw - 40px));
      margin: 0 0 8px;
      padding: 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--card);
    }
    .floating-create :global(.floating-trigger),
    .floating-create > .share-actions > form :global(button) {
      width: 56px;
      height: 56px;
      border-radius: 50%;
      padding: 0;
      box-shadow: 0 4px 20px var(--shadow);
    }
    .floating-create :global(.floating-trigger svg),
    .floating-create > .share-actions > form :global(button svg) {
      width: 28px;
      height: 28px;
    }
    .feed-end {
      padding-bottom: 96px;
    }
    .drafts-column,
    .drafts-filters,
    .draft-search,
    .drafts-actions {
      border-inline: 0;
    }
    .draft-meta,
    .draft-placeholder {
      margin-left: 62px;
      margin-right: 12px;
    }
    .draft-meta:has(.platform-versions) {
      flex-wrap: wrap;
      column-gap: 0;
    }
  }
  @media (max-width: 360px) {
    .drafts-filters :global(button) {
      padding-inline: 4px;
      gap: 4px;
      font-size: 12px;
    }
  }
</style>
