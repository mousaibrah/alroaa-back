export interface OrderedLesson {
  id: number;
  durationSec: number | null;
  // The lesson's exam that must be passed to open the next lesson (only an
  // exam with questions counts); null or missing when there is none.
  examId?: number | null;
}
