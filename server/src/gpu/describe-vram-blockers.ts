/* Turns "the GPU is full" into "THIS is what's holding it, and here is the
   button that frees it" (#1839).

   Lists models the USER controls whose VRAM admission has not freed for the
   refused op (a model in use, or that the sidecar's ladder exempts). An
   IDLE resident Qwen base is excluded: evict-idle-tts.ts frees both for a
   non-Qwen op (Coqui/Kokoro, finding 5) and for a voice design. For a Qwen
   synth or mint it frees neither (#6417: the tiers never evict each other).
   So for a refused Qwen synth, `/load` or clone (`blockedQwenTier`) the OTHER
   resident tier is listed, with its Stop control; a mint needs both tiers, so
   none is listed for it. During a render or repair the remedy is to wait, or
   for the render's own synth to pause first; the only repair's own synth gets
   the Stop (#5162).

   Coqui XTTS is named whenever it is resident on the GPU (#5000, owner
   decision); a Coqui reported on the CPU holds no VRAM and is skipped, as
   Kokoro is. When the refused op is itself Coqui the remedy is to wait if it is
   busy, otherwise to free memory used by other programs or attach a second GPU
   (the sidecar never evicts Coqui for a Coqui op), and never to stop it. #1894
   left it out because the sidecar's admission path reclaims an idle XTTS, but
   a refusal is still reachable while Coqui is in use or was used in the last
   30 seconds, and the user then got no actionable line. While a render or
   repair is in flight the remedy is to wait, so nobody is told to stop a live
   render — except when the refused op is itself that render's or repair's own
   Coqui synth (a splice, QA repair or render line): there is nothing else to
   wait for, so it gets the Coqui-op wording above. A Coqui audition during a
   render keeps the wait.

   Kokoro stays listed. When the refused op is itself Kokoro (#5180, owner
   decision) it is never told to stop Kokoro or to turn off its preload, since
   either unloads the model that op has to reload: its remedy is the Coqui-op
   wording above, including when it is the render's or repair's own synth
   (however many repairs are registered). A Kokoro audition during a render
   keeps the wait.

   For an op of any other engine, Kokoro's remedy while a render or repair is
   in flight is to wait, with one exception (#5162, owner decision): when a
   splice or QA repair is the only thing in flight and the refused op is that
   repair's own synth, the message is shown after the repair has failed, so
   Kokoro gets the same remedy as when nothing is in flight. A chapter render's
   own synth keeps the wait (#4079): the render goes on to further lines and may
   reload Kokoro as a fallback. Known residue: a Listen-row QA repair can run
   during a render and reads as repair-only in the render's chapter gap
   (./evict-idle-tts.ts), so there the new remedy may advise Stop Kokoro while
   the render is between chapters; Kokoro reloads on its next fallback line,
   which #4079 accepted. Kokoro has a Stop pill reachable wherever it's resident
   (the top bar / global TTS notice banner —
   src/components/tts-notice-banner.tsx). When the "Preload Kokoro at startup"
   setting is ON, stopping it only frees the VRAM until the sidecar next
   restarts, so the actionable fix names the setting. When the setting is OFF
   (the default) Kokoro was loaded on demand by a render that needed it, and
   the setting is not the cause — the remedy names the Stop control instead
   (#4066: the old copy said "Turn off Preload Kokoro" with preload already
   off). For every op, a Kokoro reported on the CPU holds no VRAM and is not
   listed.

   #4066 — a voice design auto-frees the standard Qwen base and an on-GPU
   Kokoro, and a Quality op the Kokoro only (#6417: the Qwen tiers never evict
   each other; ./evict-idle-tts.ts), EXCEPT while a render is
   in flight, where that model may be in use. In that one case the standard
   Qwen model IS the blocker and the honest remedy is to wait or pause, so it
   is named when `generationActive` is set.

   #4533 — the same goes for a base a LIVE voice design (the standard 0.6B) or
   variant mint (the Quality 1.7B) is using: the lever deliberately holds it
   back, so it is not idle and is named here with a "wait" remedy
   (`designInFlight` / `mintInFlight`). */

export interface VramBlocker {
  /** Display name, as the user sees it in the UI. */
  model: string;
  /** Imperative sentence naming the control that frees it. */
  remedy: string;
}

export interface VramBlockerHealth {
  /** #5000 — Coqui XTTS residency. Named again by owner decision: the refusal
      is reachable while Coqui is in use or was used in the last 30 seconds.
      During a render or repair (`generationActive`) the remedy is to wait (unless the
      refused op is that render's or repair's own Coqui synth, see `blockedEngine`),
      so nobody is told to stop a live render. */
  coquiLoaded?: boolean;
  /** #5000 — Coqui's device family from the sidecar's device map. 'cpu' means
      it holds no VRAM and is not listed (as Kokoro, #4066); absent/unknown is
      treated as possibly-GPU. */
  coquiDevice?: string | null;
  kokoroLoaded?: boolean;
  qwenLoaded?: boolean;
  qwenBase17Loaded?: boolean;
  /** Unlike the resident-model flags above, a VoiceDesign IS worth naming:
      while it's genuinely IN-FLIGHT (a design forward actively computing),
      there is no auto-evict for it at all — same as Kokoro/Coqui/Qwen base
      being mid-forward. Once it's merely RESIDENT-AND-IDLE, the sidecar's
      own admission ladder auto-evicts it immediately (ttl 0) as a side
      effect of the *next* admission attempt on that card
      (`_idle_evict_steps` in main.py) — but that's a side effect of a later
      retry, not of the request that has already been denied, so "wait it
      out" is still the whole correct remedy either way: either the
      in-flight design finishes, or the next retry's own admission ladder
      sweeps the idle one. So unlike an idle Qwen base this is the one
      blocker where "wait it out" is the whole remedy, not noise on top of
      an action already taken (#2678). A resident Coqui is also named
      (#5000), with its Stop button as the remedy unless a render or a Coqui
      op is the one waiting. */
  qwenDesignResident?: boolean;
  /** #4066 — the effective "Preload Kokoro at startup" setting. Only when it
      is on is the setting the remedy for a resident Kokoro, and never for a
      refused Kokoro op (see `blockedEngine`). */
  kokoroPreload?: boolean;
  /** #4066 — Kokoro's device family from the sidecar's device map. 'cpu'
      means it holds no VRAM; absent/unknown is treated as possibly-GPU. */
  kokoroDevice?: string | null;
  /** #4066 — a chapter render is known to be in flight, so the auto-free
      declined and a resident standard Qwen model is in use by it. */
  generationActive?: boolean;
  /** #4075 — the only thing in flight is a splice or QA repair, not a chapter
      render. It cannot be paused, so the remedy for what it may be using is to
      wait (for Coqui and Kokoro, see `blockedOpIsRender` for the refused op
      being the repair's own synth). Only read alongside `generationActive`. */
  repairOnly?: boolean;
  /** #5162 — how many splices/QA repairs are registered. The Kokoro Stop
      exception below needs exactly 1 (the refused one itself); absent or more
      keeps the wait wording. Not read for a refused Kokoro op (#5180). */
  repairCount?: number;
  /** #4066 — the blocked op is that render's own synth call, so the render is
      the one asking for capacity and is never named as what holds the Qwen
      model (#6417: except the other Qwen tier, see `blockedQwenTier`). Kokoro still gets the wait remedy during a render, except when the
      op is itself a Kokoro one (#5180, see `blockedEngine`), or when
      `repairOnly` is also set and `repairCount === 1` (#5162: the repair's own
      synth has failed, so there is nothing to wait for). Coqui gets the wait
      remedy unless the op is itself a Coqui one (see `blockedEngine`). */
  blockedOpIsRender?: boolean;
  /** #5000 — the engine of the refused op. When it is 'coqui', Stop Coqui is
      never advised: the sidecar's own eviction leaves Coqui out for a Coqui op
      (it would unload the model that op is about to reload), so the remedy is
      to wait if it is busy, otherwise to free memory used by other programs
      or attach a second GPU. While a render or repair is in flight a Coqui op
      that is NOT itself that render/repair (an audition) still gets the
      render/repair wait; the render's or repair's own Coqui synth
      (`blockedOpIsRender`) does not, since it would be told to wait for itself.
      'kokoro' follows the same rule for the Kokoro entry (#5180): a Kokoro op
      is never told to stop Kokoro or turn off its preload, because stopping
      unloads the model the op has to reload. */
  blockedEngine?: string;
  /** #6417 — the tier of the refused Qwen synth, `/load` or clone. The other
      tier, when resident, is listed: nothing frees it for this op but the user. */
  blockedQwenTier?: '0.6b' | '1.7b';
  /** #4533 — a voice design is in flight, so the lever held the standard Qwen
      base back for it. */
  designInFlight?: boolean;
  /** #4533 — a variant mint is in flight, so the lever held the Quality Qwen
      base back for it. */
  mintInFlight?: boolean;
}

const REPAIR_WAIT = 'A chapter repair is in progress and may be using it — wait for it to finish, then try again.';
const RENDER_WAIT =
  'A chapter render is in progress and may be using it — wait for the render to finish, or pause it, then try again.';
/* The remedy for a refused op on the very engine that is listed: no Stop. */
const OWN_ENGINE_REMEDY =
  'If it is busy, wait for it to finish; otherwise free graphics memory used by other programs, or attach a second GPU.';

export function describeVramBlockers(health: VramBlockerHealth): VramBlocker[] {
  const out: VramBlocker[] = [];
  const inUseWait = health.repairOnly ? REPAIR_WAIT : RENDER_WAIT;
  const coquiOp = health.blockedEngine === 'coqui';
  const kokoroOp = health.blockedEngine === 'kokoro';
  if (health.coquiLoaded && health.coquiDevice !== 'cpu') {
    out.push({
      model: 'Coqui XTTS',
      remedy:
        health.generationActive && !(coquiOp && health.blockedOpIsRender)
          ? inUseWait
          : coquiOp
            ? OWN_ENGINE_REMEDY
            : 'If it is busy, wait for it to finish; otherwise press "Stop Coqui XTTS" in the "Voice engines loaded" row under the top bar.',
    });
  }
  if (health.kokoroLoaded && health.kokoroDevice !== 'cpu') {
    out.push({
      model: 'Kokoro',
      /* During a render, Stop would kill a Kokoro fallback line in flight —
         the same "never advise a destructive action" rule as Coqui above.
         Exception (#5162): a splice/QA repair's own refused synth, with nothing
         else known in flight, must not be told to wait for itself (see the
         header for the chapter-gap residue). Only when it is the ONLY repair
         registered: a second one (another chapter or book) may be using this
         Kokoro, so Stop would kill its line — keep the wait.
         A refused Kokoro op is never told to stop Kokoro or turn off its
         preload (#5180): stopping unloads the model the op has to reload. As
         the render's or repair's own synth it is not told to wait for itself
         either, whatever the repair count. */
      remedy:
        health.generationActive &&
        !(health.blockedOpIsRender && (kokoroOp || (health.repairOnly && health.repairCount === 1)))
          ? inUseWait
          : kokoroOp
            ? OWN_ENGINE_REMEDY
            : health.kokoroPreload
              ? 'Turn off "Preload Kokoro at startup" in settings.'
              : 'Press "Stop Kokoro" in the "Voice engines loaded" row under the top bar.',
    });
  }
  if (health.generationActive && !health.blockedOpIsRender && (health.qwenLoaded || health.qwenBase17Loaded)) {
    out.push({
      model: health.qwenLoaded ? 'The standard Qwen voice model' : 'The Quality Qwen voice model',
      remedy: health.repairOnly
        ? 'It is in use by the chapter repair in progress — wait for it to finish, then try again.'
        : 'It is in use by the chapter render in progress — wait for the render to finish, or pause it, then try again.',
    });
  }
  if (health.designInFlight && health.qwenLoaded && !out.some((b) => b.model === 'The standard Qwen voice model')) {
    out.push({
      model: 'The standard Qwen voice model',
      remedy: 'It is in use by the voice design in progress — wait for the design to finish, then try again.',
    });
  }
  if (health.mintInFlight && health.qwenBase17Loaded && !out.some((b) => b.model === 'The Quality Qwen voice model')) {
    out.push({
      model: 'The Quality Qwen voice model',
      remedy: 'It is in use by the voice variant being made — wait for the variant to finish, then try again.',
    });
  }
  const tier = health.blockedQwenTier;
  if (tier && (tier === '1.7b' ? health.qwenLoaded : health.qwenBase17Loaded)) {
    const model = tier === '1.7b' ? 'The standard Qwen voice model' : 'The Quality Qwen voice model';
    const control = tier === '1.7b' ? '"Qwen"' : '"Qwen 1.7B"';
    const ownRepair = health.blockedOpIsRender && health.repairOnly && health.repairCount === 1;
    if (!out.some((b) => b.model === model)) {
      out.push({
        model,
        remedy:
          !health.generationActive || ownRepair
            ? `If it is busy, wait for it to finish; otherwise press Stop on ${control} in the Status menu.`
            : health.blockedOpIsRender && !health.repairOnly
              ? `A chapter render is in progress and may be using it — pause the render, press Stop on ${control} in the Status menu, then try again.`
              : inUseWait,
      });
    }
  }
  /* The in-flight design above already says to wait for the design: don't list it twice. */
  if (health.qwenDesignResident && !(health.designInFlight && health.qwenLoaded)) {
    out.push({
      model: 'A voice design',
      remedy: 'Wait for the in-progress voice design to finish — it frees automatically once idle.',
    });
  }
  return out;
}
