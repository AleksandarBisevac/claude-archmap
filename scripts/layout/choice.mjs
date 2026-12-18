// layout/choice.mjs - the passes of a group state and the drawing kept from them: pack and route, widen and go again while a channel is
// short of its lanes, then finish the drawings against each other (with the prune) and keep the least crowded.
// Part of scripts/layout.mjs (the entry: layoutModel and the CLI); it never imports the entry.

import { packState, widen, WIDEN_PASSES, WIDEN_EXTRA } from './packing.mjs';
import { routeState, settleRoutes, sweepOf, residuePass, RESIDUE_SLACK } from './routing.mjs';
import { badgeState } from './badges.mjs';
import { crowdingOf } from './crowding.mjs';

// one drawing of the state: its boxes packed with the gap widths `wide`, its lines routed
const draw = (state, wide) => routeState(state, packState(state, wide));

// the crowding of a drawing, counted as the tests count it (BUG-94-ng0: crowdingOf, one definition of a crowding for the choice between
// drawings and for the assertions: a badge pill over the raw line of another, a pair of aggregated lines sharing a track)
function crowdOf({ typeN, groupIds }, { out }) {
  const c = crowdingOf(out.edges, typeN, (id) => groupIds.has(id));
  return c.shared.length + c.under.length;
}

// BUG-99-ng0: the prune compares like with like: the drawing is counted by crowdingOf, the measure `beat` is in and the drawings
// are chosen by (its badges are placed, so it reads as it stands), not by the residue pass's own count (the badges' lines
// counted with the viewer's spread, the sweep's tracks at 10px), which reads higher than the final measure at the margins
// The crowding of a drawing pruned, null for one to take on.
function pruned(state, drawing, beat) {
  const { stats } = state;
  if (!(beat < Infinity)) return null;
  const c0 = crowdOf(state, drawing);
  const slack = stats && stats.slack !== undefined ? stats.slack : RESIDUE_SLACK; // (`stats.slack`: a check's own slack)
  // (`stats.prunes`: each prune decided, with the residue pass's own count of the drawing, the one the prune was made on before)
  if (stats) (stats.prunes ??= []).push({ crowd: c0, legacy: drawing.pills.reduce((n, b) => n + b.lines, 0) + sweepOf(state, drawing).shared.reduce((n, c) => n + c, 0) / 2, beat, slack });
  return c0 > beat + slack ? c0 : null;
}

// Finishes a drawing (once): its routes settled, its badges placed, the residue pass, and returns the crowding left.
// BUG-87-ng0: `beat`, when given, is the crowding of a drawing this one is compared with: one that holds more than RESIDUE_SLACK
// over it after the passes before the residue pass is not taken further (the crowding it returns is then not final)
function finish(state, drawing, beat = Infinity) {
  settleRoutes(state, drawing);
  badgeState(state, drawing);
  const c0 = pruned(state, drawing, beat);
  if (c0 !== null) return c0;
  residuePass(state, drawing);
  return crowdOf(state, drawing);
}

/** The drawing of the state: the widening passes, then the choice between their drawings. Fills the state's `stats` and `capFlag`. */
export function chooseDrawing(state) {
  const { stats, growth, capFlag } = state;
  // P20-R6: a state packs again only while lane demand remains and the widening grows a gap; `stats`, an object of the caller's,
  // is given the passes made and the lane demand (the channels short of their lanes) each left. A rule that stopped once the
  // demand did not shrink, keeping the last or the least-demand packing, saved 4 of the hub fixture's 61 passes but put 3 or 6
  // crowdings back into l20's spoke fixture: a pass whose count of short channels grows still widens the gaps a later one needs
  let wide = new Map(), drawn = draw(state, wide);
  const drawnAll = [drawn];
  const demand = [drawn.demands.length];
  const baseH = Math.max(0, ...Object.values(drawn.out.zones).map((z) => z.y + z.h));
  const rowRoom = Math.floor(growth * baseH);
  if (capFlag) capFlag.baseH = baseH;
  for (let pass = 0; pass < WIDEN_PASSES && drawn.demands.length; pass++) {
    const next = widen(state, wide, drawn, rowRoom);
    if (!next) break;
    wide = next;
    drawn = draw(state, wide);
    drawnAll.push(drawn);
    demand.push(drawn.demands.length);
  }
  if (stats) Object.assign(stats, { passes: demand.length, demand, baseHeight: baseH });
  // BUG-87-ng0: the demand a pass leaves does not fall from pass to pass (the hub fixture's notifications-inbox state: 12, 4, 2, 9), and
  // the last drawing is not always the least crowded. When it holds a crowding, the passes before it are drawn too (the later
  // first) and the one with the fewest crowdings (crowdingOf, the measure the tests assert) is the state, the later on a tie; a
  // state with none is drawn as it was
  // (BUG-99-ng0: `stats.exhaustive`, set by a caller, takes every drawing through the residue pass whatever it holds, and `stats.passCrowding`
  // is then the crowding each pass finished with, by pass: the check that the prune of finish loses no drawing the measure prefers)
  const all = !!(stats && stats.exhaustive);
  let crowd = finish(state, drawn);
  const passCrowding = [];
  passCrowding[drawnAll.length - 1] = crowd;
  for (let i = drawnAll.length - 2; (all || crowd) && i >= 0; i--) {
    const c = finish(state, drawnAll[i], all ? Infinity : crowd);
    passCrowding[i] = c;
    if (c < crowd) { drawn = drawnAll[i]; crowd = c; }
  }
  // BUG-112-ng0: a chosen drawing that still holds a crowding is widened further (WIDEN_EXTRA more passes, from the last pass drawn):
  // the channels the last pass left short of lanes are what the crowding is made of (the hub fixture's shared and user-onboarding
  // states, a channel of five lines within 18px), and a later pass can leave none. Each is finished against the best so far and
  // taken only when it holds fewer crowdings; a state with none does not come here, so its drawing and its work are as before
  let last = drawnAll[drawnAll.length - 1];
  for (let extra = 0; crowd && extra < WIDEN_EXTRA && last.demands.length; extra++) {
    const next = widen(state, wide, last, rowRoom);
    if (!next) break;
    wide = next;
    last = draw(state, wide);
    drawnAll.push(last);
    demand.push(last.demands.length);
    const c = finish(state, last, all ? Infinity : crowd);
    passCrowding[drawnAll.length - 1] = c;
    if (c < crowd) { drawn = last; crowd = c; }
  }
  if (stats && demand.length > stats.passes) Object.assign(stats, { passes: demand.length, demand });
  if (all) stats.passCrowding = passCrowding;
  // BUG-100-ng0: with `exhaustive`, every drawing is finished, so each pass's drawn output and its repairs are reported by pass: the
  // check that `stats.repairs` is the repairs of the drawing whose output is the layout returned
  if (all) { stats.passRepairs = drawnAll.map((d) => d.repairs); stats.passOut = drawnAll.map((d) => d.out); }
  if (stats) stats.crowding = crowd; // BUG-94-ng0: the crowding of the chosen drawing, counted by crowdingOf
  if (stats) stats.repairs = drawn.repairs; // BUG-96-ng0: the chosen drawing's repairs; `repairsTried` counts every drawing finished
  return drawn;
}
