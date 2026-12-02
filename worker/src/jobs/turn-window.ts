export interface PendingTurn { id: string; role: string; content: string; extraction_offset: number; }
export interface TurnSlice { id: string; start: number; end: number; complete: boolean; }
export function planTurnWindow(turns: PendingTurn[], maxChars = 12000) {
  if (!Number.isInteger(maxChars) || maxChars < 128) throw new Error('invalid transcript budget');
  const parts: string[] = []; const slices: TurnSlice[] = []; let used = 0;
  for (const turn of turns) {
    const start = turn.extraction_offset;
    if (!Number.isInteger(start) || start < 0 || start > turn.content.length) throw new Error('invalid extraction offset');
    const prefix = `[${turn.role}${start ? ' continued' : ''}] `;
    const available = maxChars - used - prefix.length - (parts.length ? 1 : 0);
    if (available <= 0) break;
    let end = Math.min(turn.content.length, start + available);
    // Avoid splitting a UTF-16 surrogate pair.
    if (end < turn.content.length && /[\uD800-\uDBFF]/.test(turn.content[end - 1] ?? '')) end--;
    if (end === start && start < turn.content.length) break;
    const complete = end === turn.content.length;
    parts.push(prefix + turn.content.slice(start, end)); slices.push({id:turn.id,start,end,complete});
    used += prefix.length + end - start + (parts.length > 1 ? 1 : 0);
    if (!complete) break;
  }
  return {transcript:parts.join('\n'),slices};
}
