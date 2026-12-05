/* #5145 - a `chapter_analysis_mismatch` refusal (Generate, or a Restructure action) names the
   chapter whose saved analysis does not match its text. The server's sentence goes on that
   chapter's Generate row as an analysis-gap note, which is also what gives an unrendered row a
   Re-analyse control. Only an included chapter the book holds gets one (an excluded row has no
   gap note). Returns the `setAnalysisGap` payload, or null when the error is not that refusal. */
import { AnalysisError } from './api';

export function mismatchedChapterGap(
  e: unknown,
  chapters: ReadonlyArray<{ id: number; excluded?: boolean }>,
): { chapterId: number; message: string } | null {
  if (!(e instanceof AnalysisError) || e.code !== 'chapter_analysis_mismatch' || e.chapterId === undefined) return null;
  const named = chapters.find((c) => c.id === e.chapterId);
  if (!named || named.excluded === true) return null;
  return { chapterId: e.chapterId, message: e.message };
}
