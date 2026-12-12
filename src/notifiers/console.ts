import type { Mention, Notifier } from '../core/types.ts';
import { formatMention } from '../core/format.ts';

export class ConsoleNotifier implements Notifier {
  readonly name = 'console';
  private readonly write: (line: string) => void;

  private readonly summaryOnly: boolean;

  /** summaryOnly: 件数だけを出し、差出人や本文は出さない（クラウドでは記録が事業者側に残るため） */
  constructor(write: (line: string) => void = (l) => console.log(l), summaryOnly = false) {
    this.write = write;
    this.summaryOnly = summaryOnly;
  }

  async notify(mentions: Mention[]): Promise<void> {
    if (mentions.length === 0) return;
    this.write(`🔔 新しい返信・メンションが ${mentions.length} 件あります`);
    if (this.summaryOnly) return;
    for (const m of mentions) this.write(formatMention(m, false));
  }
}
