-- =====================================================================
-- Lesson exams
--
-- An exam can now belong to one lesson (exams.lesson_id). The learner must
-- pass it to open the next lesson; failing it (or running out of time) resets
-- the lesson, which has to be watched again before the next try. Exams with
-- lesson_id NULL are course (final) exams, as before: they open once every
-- lesson is watched and its exam passed.
--
-- psql "$DATABASE_URL" -f database/lessons_exam.sql
--
-- Part 1 changes the schema. Part 2 adds mock data to try the flow: one free
-- course with lesson exams and a final exam, and an enrolled student. Both
-- parts are safe to run again. To skip the mock data, run only part 1.
-- =====================================================================


-- =====================================================================
-- Part 1: schema
-- =====================================================================
BEGIN;

ALTER TABLE exams
    ADD COLUMN IF NOT EXISTS lesson_id INTEGER REFERENCES lessons(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_exams_lesson_id ON exams(lesson_id);

-- At most one live exam per lesson
CREATE UNIQUE INDEX IF NOT EXISTS ux_exams_one_per_lesson
    ON exams(lesson_id) WHERE lesson_id IS NOT NULL AND is_deleted = FALSE;

COMMIT;


-- =====================================================================
-- Part 2: mock data
--
--   Course : "Lesson Exams Demo" (slug lesson-exams-demo), free, published,
--            written by the admin user (admin@rnec.sa, else the first admin).
--   Student: student@alroaa.test / Student@123, verified and already enrolled.
--
--   Section 1  Getting started
--     1. Welcome (video, 10 s)            -> exam "Lesson 1 quiz" (pass 2 of 3)
--     2. Reading the site (text)          -> exam "Lesson 2 quiz" (pass 2 of 2)
--   Section 2  In the field
--     3. A short field clip (video, 5 s)  -> no exam: opens lesson 4 once watched
--     4. Writing it up (text)             -> exam "Lesson 4 quiz", 2-minute timer
--   Final exam "Final exam" (pass 3 of 4), open once all of the above is done.
--
--   The correct answers are written next to each question below. Text
--   lessons are completed with "Mark as complete"; video lessons at 95% of
--   their duration.
-- =====================================================================
BEGIN;

-- Option texts in display order; p_correct holds the 1-based correct ones.
CREATE FUNCTION pg_temp.add_question(
    p_exam_id int, p_sort int,
    p_text_en text, p_text_ar text,
    p_type question_type, p_points numeric,
    p_options_en text[], p_options_ar text[], p_correct int[]
) RETURNS void AS $$
DECLARE
    v_question_id int;
BEGIN
    IF cardinality(p_options_en) <> cardinality(p_options_ar) THEN
        RAISE EXCEPTION 'EN/AR option count mismatch for question: %', p_text_en;
    END IF;

    INSERT INTO questions (exam_id, text_en, text_ar, question_type, points, sort_order)
    VALUES (p_exam_id, p_text_en, p_text_ar, p_type, p_points, p_sort)
    RETURNING id INTO v_question_id;

    INSERT INTO question_options (question_id, option_text_en, option_text_ar, is_correct, sort_order)
    SELECT v_question_id, o.txt_en, o.txt_ar, o.idx = ANY (p_correct), o.idx
      FROM unnest(p_options_en, p_options_ar) WITH ORDINALITY AS o(txt_en, txt_ar, idx);
END;
$$ LANGUAGE plpgsql;

-- The demo student (password: Student@123)
INSERT INTO users (first_name, last_name, email, password, role_id, email_verified_at)
SELECT 'Demo', 'Student', 'student@alroaa.test',
       '$2b$10$soI6GdTGLxd4qk5VQ5mTSey7w14bQaE9A.H0OE5hUyWusnuHcrez2',
       r.id, NOW()
  FROM roles r
 WHERE r.name = 'user'
ON CONFLICT (email) DO NOTHING;

DO $$
DECLARE
    v_author  int;
    v_student int;
    v_course  int;
    v_s1 int; v_s2 int;
    v_l1 int; v_l2 int; v_l3 int; v_l4 int;
    v_exam int;
BEGIN
    IF EXISTS (SELECT 1 FROM courses WHERE slug = 'lesson-exams-demo') THEN
        RAISE NOTICE 'The demo course already exists: mock data skipped.';
        RETURN;
    END IF;

    SELECT COALESCE(
        (SELECT id FROM users WHERE email = 'admin@rnec.sa' AND is_deleted = FALSE),
        (SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
          WHERE r.name = 'admin' AND u.is_deleted = FALSE ORDER BY u.id LIMIT 1))
      INTO v_author;
    IF v_author IS NULL THEN
        RAISE EXCEPTION 'No admin user found: run database/seed.sql first.';
    END IF;

    -- ---- course
    INSERT INTO courses (title_en, title_ar, slug, description_en, description_ar,
                         price, currency, status, author_id)
    VALUES ('Lesson Exams Demo', 'تجربة اختبارات الدروس', 'lesson-exams-demo',
            'A short demo course to try lesson exams: pass the exam of a lesson to open the next one. Fail it and you watch the lesson again.',
            'دورة تجريبية قصيرة لتجربة اختبارات الدروس: اجتز اختبار الدرس لفتح الدرس التالي، وإن لم تجتزه فعليك مشاهدة الدرس مرة أخرى.',
            0, 'SAR', 'published', v_author)
    RETURNING id INTO v_course;

    -- ---- sections
    INSERT INTO course_sections (course_id, title_en, title_ar, sort_order)
    VALUES (v_course, 'Getting started', 'البداية', 1)
    RETURNING id INTO v_s1;
    INSERT INTO course_sections (course_id, title_en, title_ar, sort_order)
    VALUES (v_course, 'In the field', 'في الميدان', 2)
    RETURNING id INTO v_s2;

    -- ---- lessons (public sample videos; the durations match the files)
    INSERT INTO lessons (section_id, title_en, title_ar, description_en, description_ar,
                         lesson_type, content_url, duration_sec, sort_order, is_preview)
    VALUES (v_s1, 'Welcome', 'مرحباً',
            'Watch this short clip to the end, then take the lesson quiz.',
            'شاهد هذا المقطع القصير حتى النهاية، ثم أجب عن اختبار الدرس.',
            'video', 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4',
            10, 1, FALSE)
    RETURNING id INTO v_l1;

    INSERT INTO lessons (section_id, title_en, title_ar, description_en, description_ar,
                         lesson_type, duration_sec, sort_order, is_preview)
    VALUES (v_s1, 'Reading the site', 'قراءة الموقع',
            E'Before a visit, read the site file: its activity, its permits and the last inspection report.\nOn site, note what you see, not what you think caused it.',
            E'قبل الزيارة، اقرأ ملف الموقع: نشاطه وتراخيصه وآخر تقرير تفتيش.\nفي الموقع، دوّن ما تراه لا ما تظن أنه السبب.',
            'text', NULL, 2, FALSE)
    RETURNING id INTO v_l2;

    INSERT INTO lessons (section_id, title_en, title_ar, description_en, description_ar,
                         lesson_type, content_url, duration_sec, sort_order, is_preview)
    VALUES (v_s2, 'A short field clip', 'مقطع ميداني قصير',
            'This lesson has no exam: watching it opens the next lesson.',
            'لا يوجد اختبار لهذا الدرس: مشاهدته تفتح الدرس التالي.',
            'video', 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
            5, 1, FALSE)
    RETURNING id INTO v_l3;

    INSERT INTO lessons (section_id, title_en, title_ar, description_en, description_ar,
                         lesson_type, duration_sec, sort_order, is_preview)
    VALUES (v_s2, 'Writing it up', 'كتابة التقرير',
            E'A good report separates observations from conclusions and backs each finding with evidence.\nThis lesson''s quiz has a 2-minute timer.',
            E'التقرير الجيد يفصل بين الملاحظات والاستنتاجات ويدعم كل نتيجة بدليل.\nاختبار هذا الدرس له مؤقت مدته دقيقتان.',
            'text', NULL, 2, FALSE)
    RETURNING id INTO v_l4;

    -- ---- lesson 1 quiz: 3 questions of 1 point, pass with 2
    INSERT INTO exams (course_id, lesson_id, title_en, title_ar, description_en, description_ar,
                       passing_score, duration_sec)
    VALUES (v_course, v_l1, 'Lesson 1 quiz', 'اختبار الدرس 1',
            'Pass it to open the next lesson.', 'اجتزه لفتح الدرس التالي.', 2, NULL)
    RETURNING id INTO v_exam;
    -- correct: Rabbit
    PERFORM pg_temp.add_question(v_exam, 1,
        'Which animal is the main character of the clip?', 'ما الحيوان الذي يظهر بطلاً في المقطع؟',
        'single_choice', 1,
        ARRAY['Rabbit','Lion','Eagle'], ARRAY['أرنب','أسد','نسر'], ARRAY[1]);
    -- correct: True
    PERFORM pg_temp.add_question(v_exam, 2,
        'The next lesson stays locked until you pass this quiz.', 'يبقى الدرس التالي مقفلاً حتى تجتاز هذا الاختبار.',
        'true_false', 1,
        ARRAY['True','False'], ARRAY['صح','خطأ'], ARRAY[1]);
    -- correct: Watch the lesson again
    PERFORM pg_temp.add_question(v_exam, 3,
        'What happens if you fail a lesson quiz?', 'ماذا يحدث إذا لم تجتز اختبار الدرس؟',
        'single_choice', 1,
        ARRAY['Nothing, you retake it at once','You watch the lesson again, then retake it','The course is closed'],
        ARRAY['لا شيء، تعيده فوراً','تشاهد الدرس مرة أخرى ثم تعيد الاختبار','تُغلق الدورة'],
        ARRAY[2]);

    -- ---- lesson 2 quiz: 2 questions of 1 point, pass with 2 (no mistakes)
    INSERT INTO exams (course_id, lesson_id, title_en, title_ar, passing_score, duration_sec)
    VALUES (v_course, v_l2, 'Lesson 2 quiz', 'اختبار الدرس 2', 2, NULL)
    RETURNING id INTO v_exam;
    -- correct: The site's permits + The last inspection report
    PERFORM pg_temp.add_question(v_exam, 1,
        'What should you read before a visit? (choose all that apply)', 'ماذا تقرأ قبل الزيارة؟ (اختر كل ما ينطبق)',
        'multiple_choice', 1,
        ARRAY['The site''s permits','The last inspection report','Social media comments'],
        ARRAY['تراخيص الموقع','آخر تقرير تفتيش','تعليقات وسائل التواصل'],
        ARRAY[1,2]);
    -- correct: False
    PERFORM pg_temp.add_question(v_exam, 2,
        'On site you should write down what you think caused a problem.', 'في الموقع يجب أن تدوّن ما تظن أنه سبب المشكلة.',
        'true_false', 1,
        ARRAY['True','False'], ARRAY['صح','خطأ'], ARRAY[2]);

    -- lesson 3 has no exam

    -- ---- lesson 4 quiz: 2 questions of 1 point, pass with 1, 2-minute timer
    INSERT INTO exams (course_id, lesson_id, title_en, title_ar, description_en, description_ar,
                       passing_score, duration_sec)
    VALUES (v_course, v_l4, 'Lesson 4 quiz', 'اختبار الدرس 4',
            'You have 2 minutes. Running out of time counts as a fail.',
            'لديك دقيقتان. انتهاء الوقت يُعد عدم اجتياز.', 1, 120)
    RETURNING id INTO v_exam;
    -- correct: Evidence
    PERFORM pg_temp.add_question(v_exam, 1,
        'What should back each finding in a report?', 'ما الذي يجب أن يدعم كل نتيجة في التقرير؟',
        'single_choice', 1,
        ARRAY['Evidence','An opinion','A rumour'], ARRAY['دليل','رأي','إشاعة'], ARRAY[1]);
    -- correct: True
    PERFORM pg_temp.add_question(v_exam, 2,
        'A report keeps observations and conclusions apart.', 'يفصل التقرير بين الملاحظات والاستنتاجات.',
        'true_false', 1,
        ARRAY['True','False'], ARRAY['صح','خطأ'], ARRAY[1]);

    -- ---- final exam (course exam): 4 questions of 1 point, pass with 3
    INSERT INTO exams (course_id, lesson_id, title_en, title_ar, description_en, description_ar,
                       passing_score, duration_sec)
    VALUES (v_course, NULL, 'Final exam', 'الاختبار النهائي',
            'Opens once every lesson is done and its quiz passed. Pass it to get the certificate.',
            'يُفتح بعد إكمال كل الدروس واجتياز اختباراتها. اجتزه للحصول على الشهادة.', 3, 600)
    RETURNING id INTO v_exam;
    -- correct: Its permits
    PERFORM pg_temp.add_question(v_exam, 1,
        'Which document tells you what a site is allowed to do?', 'أي وثيقة توضح ما يُسمح للموقع بفعله؟',
        'single_choice', 1,
        ARRAY['Its permits','Its website','Its brochure'], ARRAY['تراخيصه','موقعه الإلكتروني','كتيّبه التعريفي'], ARRAY[1]);
    -- correct: False
    PERFORM pg_temp.add_question(v_exam, 2,
        'A conclusion and an observation are the same thing.', 'الاستنتاج والملاحظة شيء واحد.',
        'true_false', 1,
        ARRAY['True','False'], ARRAY['صح','خطأ'], ARRAY[2]);
    -- correct: Photos + Measurements
    PERFORM pg_temp.add_question(v_exam, 3,
        'Which of these are evidence? (choose all that apply)', 'أيٌّ مما يلي يُعد دليلاً؟ (اختر كل ما ينطبق)',
        'multiple_choice', 1,
        ARRAY['Photos','Measurements','A guess'], ARRAY['الصور','القياسات','التخمين'], ARRAY[1,2]);
    -- correct: Watch it again
    PERFORM pg_temp.add_question(v_exam, 4,
        'You failed a lesson quiz. What do you do next?', 'لم تجتز اختبار درس. ما الخطوة التالية؟',
        'single_choice', 1,
        ARRAY['Skip to the next lesson','Watch the lesson again, then retake the quiz','Ask for the answers'],
        ARRAY['انتقل إلى الدرس التالي','شاهد الدرس مرة أخرى ثم أعد الاختبار','اطلب الإجابات'],
        ARRAY[2]);

    -- ---- enroll the demo student (free course: no payment)
    SELECT id INTO v_student FROM users WHERE email = 'student@alroaa.test';
    INSERT INTO enrollments (user_id, course_id, status)
    VALUES (v_student, v_course, 'active')
    ON CONFLICT (user_id, course_id) DO NOTHING;

    RAISE NOTICE 'Demo course % created. Log in as student@alroaa.test / Student@123.', v_course;
END $$;

COMMIT;


-- ---------------------------------------------------------------------
-- Try the flow again from the start (the student's progress and attempts
-- in the demo course are removed):
-- ---------------------------------------------------------------------
-- DELETE FROM certificates
--  WHERE user_id = (SELECT id FROM users WHERE email = 'student@alroaa.test')
--    AND course_id = (SELECT id FROM courses WHERE slug = 'lesson-exams-demo');
-- DELETE FROM exam_attempts
--  WHERE user_id = (SELECT id FROM users WHERE email = 'student@alroaa.test')
--    AND exam_id IN (SELECT e.id FROM exams e JOIN courses c ON c.id = e.course_id
--                     WHERE c.slug = 'lesson-exams-demo');
-- DELETE FROM lesson_progress
--  WHERE user_id = (SELECT id FROM users WHERE email = 'student@alroaa.test')
--    AND lesson_id IN (SELECT l.id FROM lessons l
--                        JOIN course_sections s ON s.id = l.section_id
--                        JOIN courses c ON c.id = s.course_id
--                       WHERE c.slug = 'lesson-exams-demo');
-- UPDATE enrollments SET status = 'active', completed_at = NULL
--  WHERE user_id = (SELECT id FROM users WHERE email = 'student@alroaa.test')
--    AND course_id = (SELECT id FROM courses WHERE slug = 'lesson-exams-demo');
