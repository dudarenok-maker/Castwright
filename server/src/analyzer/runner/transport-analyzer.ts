/* Implements the Analyzer interface once, over a StageRunner (#3084). The
   stage table is identical for every engine. */
import { stage2HandoffKey, stage2ControlHandoffKey, stage2UnitsHandoffKey } from '../../handoff/protocol.js';
import {
  stage1Schema,
  stage1ChapterSchema,
  stage2ChapterSchema,
  emotionAnnotationSchema,
  scriptReviewSchema,
  stage3ChapterSchema,
  stage1GrammarSchema,
  stage1ChapterGrammarSchema,
  escalationSchema,
  nonStoryClassificationSchema,
  stage2UnitsSchema,
  stage2UnitsGrammarSchema,
  type Stage2UnitsOutput,
  type Stage1Output,
  type Stage1ChapterOutput,
  type Stage2ChapterOutput,
  type EmotionAnnotationOutput,
  type ScriptReviewOutput,
  type Stage3ChapterOutput,
  type EscalationOutput,
  type NonStoryClassificationOutput,
} from '../../handoff/schemas.js';
import type { Analyzer, StageCall } from '../types.js';
import type { StageRunner } from './stage-runner.js';
import { stripCodeFences, stripReasoningControlTokens, stripThink } from './parse.js';
import { readUnitsLineByLine } from './units-lines.js';
import { readSlippedUnits } from './units-slips.js';

function isJson(raw: string): boolean {
  try {
    JSON.parse(stripCodeFences(stripThink(raw).text));
    return true;
  } catch {
    return false;
  }
}

/* #6658 — for a units reply the normal parse refused: line by line (#6490), then, if it is
   not JSON at all, by its entries. */
function salvageUnits(raw: string, unitLines: string, chapterId: number): Stage2UnitsOutput | null {
  const byLine = readUnitsLineByLine(raw, unitLines);
  if (byLine) return byLine;
  const byEntry = isJson(raw) ? null : readSlippedUnits(raw, unitLines);
  if (byEntry) {
    console.warn(`[analyzer] stage2 units ch=${chapterId}: reply with slipped brackets or quotes read by its entries (#6658)`);
  }
  return byEntry;
}

export class TransportAnalyzer implements Analyzer {
  constructor(readonly runner: StageRunner) {}

  async runStage1(manuscriptId: string, promptMd: string, call: StageCall): Promise<Stage1Output> {
    return this.runner.runStage(
      { manuscriptId, key: '1', skillName: 'whole_book_stage1', promptMd, grammarSchema: stage1GrammarSchema, validationSchema: stage1Schema },
      call,
    );
  }

  async runStage1Chapter(manuscriptId: string, chapterId: number, promptMd: string, call: StageCall): Promise<Stage1ChapterOutput> {
    return this.runner.runStage(
      {
        manuscriptId,
        key: `1-ch${chapterId}` as const,
        skillName: 'per_chapter_stage1',
        promptMd,
        grammarSchema: stage1ChapterGrammarSchema,
        validationSchema: stage1ChapterSchema,
      },
      call,
    );
  }

  async runStage2Chapter(manuscriptId: string, chapterId: number, promptMd: string, call: StageCall): Promise<Stage2ChapterOutput> {
    const out = await this.runner.runStage(
      {
        manuscriptId,
        key: call.stage2Control
          ? stage2ControlHandoffKey(chapterId, call.stage2CallSeq)
          : stage2HandoffKey(chapterId, call.stage2CallSeq),
        skillName: 'per_chapter_stage2',
        promptMd,
        grammarSchema: stage2ChapterSchema,
        validationSchema: stage2ChapterSchema,
      },
      call,
    );
    const sentences = stripReasoningControlTokens(out.sentences, call.inputBody);
    if (sentences === out.sentences) return out;
    console.warn(`[analyzer] stage2 ch=${chapterId}: dropped an echoed reasoning-control token from the reply (#5940)`);
    return { ...out, sentences };
  }

  async runStage2ChapterUnits(manuscriptId: string, chapterId: number, promptMd: string, call: StageCall): Promise<Stage2UnitsOutput> {
    return this.runner.runStage(
      {
        manuscriptId,
        key: stage2UnitsHandoffKey(chapterId, call.stage2CallSeq),
        skillName: 'per_chapter_stage2_units',
        promptMd,
        grammarSchema: stage2UnitsGrammarSchema,
        validationSchema: stage2UnitsSchema,
        salvage: (raw) => salvageUnits(raw, call.inputBody ?? '', chapterId),
      },
      call,
    );
  }

  async runEmotionChapter(manuscriptId: string, chapterId: number, promptMd: string, call: StageCall): Promise<EmotionAnnotationOutput> {
    return this.runner.runStage(
      {
        manuscriptId,
        key: `emotion-ch${chapterId}` as const,
        skillName: 'emotion_annotation',
        promptMd,
        grammarSchema: emotionAnnotationSchema,
        validationSchema: emotionAnnotationSchema,
      },
      call,
    );
  }

  async runNonStoryClassification(
    manuscriptId: string,
    chapterId: number,
    promptMd: string,
    call: StageCall,
  ): Promise<NonStoryClassificationOutput> {
    return this.runner.runStage(
      {
        manuscriptId,
        key: `nonstory-ch${chapterId}` as const,
        skillName: 'non_story_classification',
        promptMd,
        grammarSchema: nonStoryClassificationSchema,
        validationSchema: nonStoryClassificationSchema,
      },
      call,
    );
  }

  async runScriptReviewChapter(manuscriptId: string, chapterId: number, promptMd: string, call: StageCall): Promise<ScriptReviewOutput> {
    return this.runner.runStage(
      {
        manuscriptId,
        key: `review-ch${chapterId}` as const,
        skillName: 'script_review',
        promptMd,
        grammarSchema: scriptReviewSchema,
        validationSchema: scriptReviewSchema,
      },
      call,
    );
  }

  async runStage3Chapter(manuscriptId: string, chapterId: number, promptMd: string, call: StageCall): Promise<Stage3ChapterOutput> {
    return this.runner.runStage(
      {
        manuscriptId,
        key: `instruct-ch${chapterId}` as const,
        skillName: 'instruct_annotation',
        promptMd,
        grammarSchema: stage3ChapterSchema,
        validationSchema: stage3ChapterSchema,
      },
      call,
    );
  }

  async runAttributionEscalation(
    manuscriptId: string,
    chapterId: number,
    windowIndex: number,
    prompt: string,
    call: StageCall,
  ): Promise<EscalationOutput | null> {
    return this.runner.runSingleAttempt(
      {
        manuscriptId,
        key: `escalation-ch${chapterId}-w${windowIndex}` as const,
        promptMd: prompt,
        grammarSchema: escalationSchema,
        validationSchema: escalationSchema,
      },
      call,
    );
  }
}
