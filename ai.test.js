import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { config, resolveStudentGrade } from './config.js';
import {
  generateWithTransientRetry,
  generateClientResponse,
  generateStudentFollowUp,
  getStudentPricingContext,
  getGradeCurriculumKnowledge,
  shouldUseEnglishLessonOnboarding,
  sanitizeClientResponseText
} from './ai.js';
import { getAnswerFreeHint } from './answer_feedback.js';
import { evaluateStudentTask } from './task_evaluator.js';
import { historyManager } from './history.js';

test('English lesson onboarding is only used before the first agent reply', () => {
  assert.equal(shouldUseEnglishLessonOnboarding([]), true);
  assert.equal(shouldUseEnglishLessonOnboarding([{ role: 'client', text: 'Hello' }]), true);
  assert.equal(shouldUseEnglishLessonOnboarding([
    { role: 'client', text: 'Hello' },
    { role: 'agent', text: 'May I send you a lesson now?' }
  ]), false);
});

test('answer feedback hints do not reveal expected or accepted answers', () => {
  const fallback = 'Review the lesson rule and try again.';
  assert.equal(
    getAnswerFreeHint(['goes', 'go'], 'The expected answer is goes.', fallback),
    fallback
  );
  assert.equal(
    getAnswerFreeHint(['goes', 'go'], 'After he, add -s to the verb.', fallback),
    'After he, add -s to the verb.'
  );
});

test('new-student welcome prompts ask for grade or announce only an available sample', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  let expectedPromptSection = '';
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(body.messages.some(message =>
      message.role === 'user' && message.content.includes(expectedPromptSection)));
    assert.ok(!body.messages.some(message =>
      message.role === 'user' && message.content.includes('May I send you a lesson now?')));
    return {
      ok: true,
      json: async () => ({ message: { content: 'Welcome!' } })
    };
  };

  try {
    expectedPromptSection = 'their grade is not known yet';
    assert.equal(await generateClientResponse(
      'new-welcome-test@s.whatsapp.net', 'New Student', 'Hello', [], null, false, false, null, null, 'ask_grade'
    ), 'Welcome!');
    expectedPromptSection = 'matching sample content';
    assert.equal(await generateClientResponse(
      'sample-welcome-test@s.whatsapp.net', 'New Student', 'I am in Year 3 Secondary', [], 'grade_3_secondary',
      false, false, null, null, 'sample'
    ), 'Welcome!');
    expectedPromptSection = 'no configured sample lesson';
    assert.equal(await generateClientResponse(
      'unavailable-welcome-test@s.whatsapp.net', 'New Student', 'I am in Year 2 Secondary', [],
      'grade_2_secondary', false, false, null, null, 'unavailable'
    ), 'Welcome!');
    expectedPromptSection = 'matching sample lesson, but it will not be sent';
    assert.equal(await generateClientResponse(
      'deferred-welcome-test@s.whatsapp.net', 'New Student', 'Please check this exercise', [],
      'grade_3_secondary', false, false, null, null, 'deferred'
    ), 'Welcome!');
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('first replies greet and ask only for grade when unknown, never about problems or lesson permission', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  const promptContents = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    promptContents.push(body.messages.map(message => message.content).join('\n'));
    return {
      ok: true,
      json: async () => ({ message: { content: 'Welcome!' } })
    };
  };

  try {
    await generateClientResponse(
      'first-reply-grade-unknown@s.whatsapp.net', 'New Student', 'السلام عليكم', [], null
    );
    await generateClientResponse(
      'first-reply-grade-known@s.whatsapp.net', 'New Student', 'أهلاً، أنا في الصف الثالث الثانوي', [], 'grade_3_secondary',
      true
    );
    assert.match(promptContents[0], /natural Sudanese Arabic, regardless of the language they used/i);
    assert.match(promptContents[0], /ask only which grade and stage/i);
    assert.match(promptContents[0], /Never ask permission to send lessons or ask about their English difficulties/);
    assert.match(promptContents[1], /The student's grade is known, and the app will send the matching lesson video and exercise/);
    for (const prompt of promptContents) {
      assert.match(prompt, /Always communicate with the student in natural, polite Sudanese Arabic, regardless of the language of their message/);
      assert.doesNotMatch(prompt, /What is the biggest difficulty you face in English\?/);
      assert.doesNotMatch(prompt, /May I send you a lesson now\?/);
    }
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('system instructions require Sudanese Arabic regardless of student message language', () => {
  const systemPrompt = config.getSystemPrompt();
  assert.match(systemPrompt, /اتكلم مع الطالب دائماً باللهجة السودانية الدارجة المهذبة، مهما كانت لغة رسالته/);
  assert.match(systemPrompt, /لكن الشرح والكلام معاه يكون بالسوداني/);
});

test('Year 3 Secondary AI context contains the requested English curriculum', () => {
  const curriculum = getGradeCurriculumKnowledge('grade_3_secondary');

  for (const topic of [
    'SPINE 6',
    'Treasure Island',
    'Present perfect continuous',
    'Passive voice',
    'First conditional',
    'Second conditional',
    'Third conditional',
    'Indirect (reported) speech',
    'Gerunds and infinitives',
    'Summary writing',
    'Composition writing',
    'Letter writing'
  ]) {
    assert.ok(curriculum.includes(topic), `Curriculum reference should include ${topic}`);
  }
});

test('student grade defaults to Year 3 Secondary unless another grade is known', () => {
  assert.equal(resolveStudentGrade(), 'grade_3_secondary');
  assert.equal(resolveStudentGrade(null, 'grade_2_secondary'), 'grade_2_secondary');
});

test('Year 3 Secondary curriculum is not added to other students', () => {
  assert.equal(getGradeCurriculumKnowledge('grade_2_secondary'), '');
  assert.equal(getGradeCurriculumKnowledge(null), '');
});

test('student pricing uses the WhatsApp country calling code', () => {
  assert.match(
    getStudentPricingContext('249111111111@s.whatsapp.net'),
    /17,000 Sudanese pounds \(SDG\)/
  );
  for (const [countryCode, country] of [
    ['965', 'Kuwait'],
    ['966', 'Saudi Arabia'],
    ['968', 'Oman'],
    ['971', 'UAE'],
    ['973', 'Bahrain'],
    ['974', 'Qatar']
  ]) {
    assert.match(
      getStudentPricingContext(`${countryCode}111111111@s.whatsapp.net`),
      /52,000 Sudanese pounds \(SDG\)/,
      `${country} should use the Gulf price`
    );
  }
  assert.match(
    getStudentPricingContext('14155550123@s.whatsapp.net'),
    /27,000 Sudanese pounds \(SDG\)/
  );
  assert.match(
    getStudentPricingContext('12345@lid', '966111111111@s.whatsapp.net'),
    /52,000 Sudanese pounds \(SDG\)/
  );
});

test('transient Gemini service errors are retried once', async () => {
  let attempts = 0;
  let waitedMs = 0;
  const result = await generateWithTransientRetry(async () => {
    attempts++;
    if (attempts === 1) throw new Error('[503 Service Unavailable] model is busy');
    return 'reply';
  }, async ms => { waitedMs += ms; });

  assert.equal(result, 'reply');
  assert.equal(attempts, 2);
  assert.equal(waitedMs, 1500);
});

test('transient Gemini fetch failures are retried once', async () => {
  let attempts = 0;
  let waitedMs = 0;
  const result = await generateWithTransientRetry(async () => {
    attempts++;
    if (attempts === 1) throw new TypeError('fetch failed');
    return 'reply';
  }, async ms => { waitedMs += ms; });

  assert.equal(result, 'reply');
  assert.equal(attempts, 2);
  assert.equal(waitedMs, 1500);
});

test('Gemini quota errors move to fallback without an immediate retry', async () => {
  let attempts = 0;
  let waitedMs = 0;
  await assert.rejects(generateWithTransientRetry(async () => {
    attempts++;
    throw new Error('[429 Too Many Requests] retry in 56s');
  }, async ms => { waitedMs += ms; }), /429 Too Many Requests/);

  assert.equal(attempts, 1);
  assert.equal(waitedMs, 0);
});

test('permanent Gemini request errors are not retried', async () => {
  let attempts = 0;
  await assert.rejects(generateWithTransientRetry(async () => {
    attempts++;
    throw new Error('[400 Bad Request] invalid request');
  }, async () => {}), /400 Bad Request/);
  assert.equal(attempts, 1);
});

test('student follow-ups use the local model when no Gemini keys are configured', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.model, config.ollamaModel);
    assert.doesNotMatch(
      JSON.stringify(body.messages),
      /Ask one thoughtful question|past English-learning difficulty/
    );
    return {
      ok: true,
      json: async () => ({ message: { content: 'أهلاً بيك، مستمرين مع بعض في دروس الإنجليزي إن شاء الله.' } })
    };
  };

  try {
    assert.equal(
      await generateStudentFollowUp('249111111111@s.whatsapp.net', 'Student'),
      'أهلاً بيك، مستمرين مع بعض في دروس الإنجليزي إن شاء الله.'
    );
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('incoming text gets a local response when Gemini keys are unavailable', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.model, config.ollamaModel);
    assert.ok(body.messages.some(message =>
      message.role === 'user' && message.content.includes('Hello, I need help with English.')));
    assert.ok(body.messages.some(message =>
      message.role === 'user' && message.content.includes('The student\'s grade is known, and the app will send the matching lesson video and exercise')));
    assert.ok(body.messages.some(message =>
      message.role === 'user' && message.content.includes('17,000 Sudanese pounds (SDG)')));
    assert.ok(body.messages.some(message =>
      message.role === 'user' && message.content.includes('currently working on "Present Simple: Adding -s"')));
    assert.ok(JSON.stringify(body.messages).includes('Always communicate with the student in natural, polite Sudanese Arabic'));
    return {
      ok: true,
      json: async () => ({ message: { content: 'Of course, what would you like help with?' } })
    };
  };

  try {
    assert.equal(
      await generateClientResponse(
        '249111111111@s.whatsapp.net',
        'Es Student',
        'Hello, I need help with English.',
        [],
        'grade_3_secondary',
        true,
        true,
        null,
        'Present Simple: Adding -s'
      ),
      'Of course, what would you like help with?'
    );
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('incoming images use local Ollama vision when Gemini keys are unavailable', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousVisionModel = config.ollamaVisionModel;
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  config.ollamaVisionModel = 'test-vision-model';
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'test-vision-model');
    assert.deepEqual(body.messages.at(-1).images, [
      Buffer.from('student image').toString('base64')
    ]);
    return {
      ok: true,
      json: async () => ({ message: { content: 'وصلتني الصورة، خلينا نشوفها سوا.' } })
    };
  };

  try {
    assert.equal(await generateClientResponse(
      'vision-fallback-test@s.whatsapp.net',
      'Es Student',
      'ممكن تشرح لي؟',
      [{ data: Buffer.from('student image'), mimeType: 'image/jpeg' }]
    ), 'وصلتني الصورة، خلينا نشوفها سوا.');
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    config.ollamaVisionModel = previousVisionModel;
    globalThis.fetch = previousFetch;
  }
});

test('payment questions receive the configured price and requested Bankak details', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const prompt = body.messages.find(message => message.role === 'user').content;
    assert.match(prompt, /If the student asks how much the course costs, give the applicable monthly price above/i);
    assert.match(prompt, /17,000 Sudanese pounds \(SDG\)/);
    assert.match(prompt, /Bankak\) account number 2865022/i);
    assert.match(prompt, /Mazen Mohammed Ahmed Al-Siddiq Saleh/i);
    assert.match(prompt, /If they ask for both, provide both/i);
    assert.match(prompt, /Do not bring up fees, payment, or payment details unless the student asks/i);
    assert.match(prompt, /كم رسوم الاشتراك ورقم حساب بنكك؟/);
    return {
      ok: true,
      json: async () => ({ message: { content: 'الاشتراك ١٧ ألف جنيه شهرياً. رقم حساب بنكك 2865022 باسم مازن محمد أحمد الصديق صالح.' } })
    };
  };

  try {
    assert.match(
      await generateClientResponse(
        '249111111111@s.whatsapp.net',
        'Es Student',
        'كم رسوم الاشتراك ورقم حساب بنكك؟',
        [],
        'grade_3_secondary'
      ),
      /2865022/
    );
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading uses local Ollama and requests JSON when Gemini keys are unavailable', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.deepEqual(body.format, {
      type: 'object',
      properties: {
        isTaskSubmission: { type: 'boolean' },
        allCorrect: { type: 'boolean' },
        answeredQuestionNumbers: { type: 'array', items: { type: 'integer' } },
        correctQuestionNumbers: { type: 'array', items: { type: 'integer' } },
        uncertainQuestionNumbers: { type: 'array', items: { type: 'integer' } },
        incorrectAnswers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              questionNumber: { type: 'integer' },
              studentAnswer: { type: 'string' },
              explanation: { type: 'string' }
            },
            required: ['questionNumber', 'studentAnswer', 'explanation'],
            additionalProperties: false
          }
        }
      },
      required: [
        'isTaskSubmission',
        'allCorrect',
        'answeredQuestionNumbers',
        'correctQuestionNumbers',
        'uncertainQuestionNumbers',
        'incorrectAnswers'
      ],
      additionalProperties: false
    });
    assert.deepEqual(body.options, { num_predict: 256 });
    return {
      ok: true,
      json: async () => ({
        message: {
          content: JSON.stringify({
            isTaskSubmission: true,
            allCorrect: false,
            answeredQuestionNumbers: [1],
            correctQuestionNumbers: [],
            uncertainQuestionNumbers: [],
            incorrectAnswers: [{
              questionNumber: 1,
              studentAnswer: 'He go to school.',
              explanation: 'بعد he بنضيف s للفعل في المضارع البسيط.'
            }]
          })
        }
      })
    };
  };

  try {
    assert.deepEqual(await evaluateStudentTask({
      title: 'Simple present',
      taskMessage: 'Answer the questions.',
      answerKey: ['goes']
    }, 'He go to school.'), {
      isTaskSubmission: true,
      allCorrect: false,
      answeredQuestionNumbers: [1],
      correctQuestionNumbers: [],
      uncertainQuestionNumbers: [],
      incorrectAnswers: [{
        questionNumber: 1,
        studentAnswer: 'He go to school.',
        explanation: 'بعد he بنضيف s للفعل في المضارع البسيط.'
      }],
      feedback: 'السؤال 1: إجابتك محتاجة مراجعة. بعد he بنضيف s للفعل في المضارع البسيط.'
    });
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading tries the next API key before changing Gemini models', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length, 'account-one-key', 'account-two-key');
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({
      model: /\/models\/([^:]+)/.exec(String(url))?.[1],
      apiKey: options.headers.get('x-goog-api-key')
    });
    if (requests.length === 1) {
      return {
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        json: async () => ({ error: { message: 'Quota exceeded.' } })
      };
    }
    return {
      ok: true,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                isTaskSubmission: true,
                allCorrect: false,
                answeredQuestionNumbers: [1],
                correctQuestionNumbers: [],
                uncertainQuestionNumbers: [],
                incorrectAnswers: [{
                  questionNumber: 1,
                  studentAnswer: 'He go to school.',
                  explanation: 'بعد he بنضيف s للفعل في المضارع البسيط.'
                }]
              })
            }]
          }
        }]
      })
    };
  };

  try {
    const result = await evaluateStudentTask({
      title: 'Simple present',
      taskMessage: 'Answer the question.',
      answerKey: ['goes']
    }, 'He go to school.');

    assert.equal(result.allCorrect, false);
    assert.deepEqual(requests, [
      { model: 'gemini-3.1-flash-lite', apiKey: 'account-one-key' },
      { model: 'gemini-3.1-flash-lite', apiKey: 'account-two-key' }
    ]);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading accepts a single-word answer as a complete submission', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(body.messages.some(message =>
      message.role === 'user' &&
      message.content.includes('A one-word answer can be complete')));
    assert.ok(body.messages.some(message =>
      message.role === 'user' &&
      message.content.includes('Judge meaning and the grammar being tested, not exact wording')));
    assert.ok(body.messages.some(message =>
      message.role === 'user' &&
      message.content.includes('Accept correct paraphrases, synonyms, valid equivalent forms')));
    assert.ok(body.messages.some(message =>
      message.role === 'user' &&
      message.content.includes("Do not require students to number their answers")));
    assert.ok(body.messages.some(message =>
      message.role === 'user' && message.content.includes('interprets')));
    return {
      ok: true,
      json: async () => ({
        message: {
          content: JSON.stringify({
            isTaskSubmission: true,
            allCorrect: true,
            answeredQuestionNumbers: [1],
            correctQuestionNumbers: [1],
            uncertainQuestionNumbers: [],
            incorrectAnswers: []
          })
        }
      })
    };
  };

  try {
    assert.deepEqual(await evaluateStudentTask({
      title: 'Present Simple',
      taskMessage: 'Complete the sentence: The analyst ____ the results. (interpret)',
      answerKey: ['interprets']
    }, 'interprets'), {
      isTaskSubmission: true,
      allCorrect: true,
      answeredQuestionNumbers: [1],
      correctQuestionNumbers: [1],
      uncertainQuestionNumbers: [],
      incorrectAnswers: [],
      feedback: 'صحيح، ممتاز.'
    });
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading gives Sudanese Arabic feedback for English submissions', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      message: {
        content: JSON.stringify({
          isTaskSubmission: true,
          allCorrect: false,
          answeredQuestionNumbers: [1],
          correctQuestionNumbers: [],
          uncertainQuestionNumbers: [],
          incorrectAnswers: [{
            questionNumber: 1,
            studentAnswer: 'The answer is wrong.',
            explanation: 'This is the present simple form.'
          }]
        })
      }
    })
  });

  try {
    const result = await evaluateStudentTask({
      title: 'Present Simple',
      taskMessage: 'Complete the sentence.',
      answerKey: ['goes — بعد he أو she بنضيف s للفعل في المضارع البسيط.']
    }, 'The answer is wrong.');
    assert.equal(
      result.feedback,
      'السؤال 1: إجابتك محتاجة مراجعة. بعد he أو she بنضيف s للفعل في المضارع البسيط.'
    );
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('Lesson 10 has the correct past-simple answer forms and Sudanese Arabic rule notes', () => {
  const lessons = JSON.parse(readFileSync(new URL('./lessons.json', import.meta.url), 'utf8'));
  const lesson = lessons.grade_3_secondary.lessons.find(item => item.id === 'lesson_10');

  assert.deepEqual(lesson.answerKey.map(answer => answer.split(' — ')[0]), [
    'visited',
    'played',
    'made',
    'went',
    'wrote',
    'studied',
    'drew',
    'cleaned',
    'saw',
    'told'
  ]);
  assert.ok(lesson.answerKey.every(answer => answer.includes(' — ')));
});

test('task grading deterministically accepts exact numbered answers and listed alternatives', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async () => {
    throw new Error('Exact answer matching should not call an AI grader.');
  };

  try {
    const answerKey = [
      '1: practicing — also accepted: practising',
      '2: do',
      '3: visit',
      '4: playing',
      '5: meeting',
      '6: clean',
      '7: doing',
      '8: use',
      '9: postponing',
      '10: run',
      '11: waiting',
      '12: play'
    ];
    const result = await evaluateStudentTask({
      taskMessage: 'Complete each sentence with the correct form.',
      answerKey
    }, [
      '1/practising',
      '2/do',
      '3/visit',
      '4/playing',
      '5/meeting',
      '6/clean',
      '7/doing',
      '8/use',
      '9/postponing',
      '10/run',
      '11/waiting',
      '12/play'
    ].join('\n'));

    assert.deepEqual(result, {
      isTaskSubmission: true,
      allCorrect: true,
      answeredQuestionNumbers: answerKey.map((_, index) => index + 1),
      correctQuestionNumbers: answerKey.map((_, index) => index + 1),
      uncertainQuestionNumbers: [],
      incorrectAnswers: [],
      feedback: 'صحيح، ممتاز.'
    });
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading deterministically accepts complete unnumbered answer lists in question order', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async () => {
    throw new Error('Exact unnumbered answers should not call an AI grader.');
  };

  try {
    const lessons = JSON.parse(readFileSync(new URL('./lessons.json', import.meta.url), 'utf8'));
    const lesson = lessons.grade_3_secondary.lessons.find(item => item.id === 'lesson_3');
    const result = await evaluateStudentTask(lesson, [
      'Studies',
      'enjoys',
      'Cries',
      'Finishes',
      'Drives',
      'Helps',
      'tidies',
      'Shares',
      'Studies',
      'Carries'
    ].join('\n'));

    assert.equal(result.isTaskSubmission, true);
    assert.equal(result.allCorrect, true);
    assert.deepEqual(result.answeredQuestionNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(result.correctQuestionNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(result.uncertainQuestionNumbers, []);
    assert.deepEqual(result.incorrectAnswers, []);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading accepts the verb fragments requested by Lesson 6', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async () => {
    throw new Error('Configured Lesson 6 answer fragments should not call an AI grader.');
  };

  try {
    const lessons = JSON.parse(readFileSync(new URL('./lessons.json', import.meta.url), 'utf8'));
    const lesson = lessons.grade_3_secondary.lessons.find(item => item.id === 'lesson_6');
    const result = await evaluateStudentTask(lesson, [
      'does - eat',
      'does - study',
      'does - start',
      'Does - play',
      'does - explain',
      'does - get',
      'does - go',
      'Does - stop',
      'does - do',
      'does - clean'
    ].join('\n'));

    assert.equal(result.isTaskSubmission, true);
    assert.equal(result.allCorrect, true);
    assert.deepEqual(result.answeredQuestionNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(result.correctQuestionNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(result.uncertainQuestionNumbers, []);
    assert.deepEqual(result.incorrectAnswers, []);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading maps unnumbered lists to their questions and leaves wrong forms pending', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const prompt = body.messages.at(-1).content;
    assert.match(prompt, /expectedAnswer":"drives"/);
    assert.ok(prompt.includes('STUDENT: "Drive\ntidys"'));
    assert.doesNotMatch(prompt, /expectedAnswer":"studies"/);
    return {
      ok: true,
      json: async () => ({
        message: {
          content: JSON.stringify({
            isTaskSubmission: true,
            allCorrect: false,
            answeredQuestionNumbers: [5, 7],
            correctQuestionNumbers: [],
            uncertainQuestionNumbers: [],
            incorrectAnswers: [
              {
                questionNumber: 5,
                studentAnswer: 'Drive',
                explanation: 'بعد الفاعل المفرد بنضيف s للفعل في المضارع البسيط.'
              },
              {
                questionNumber: 7,
                studentAnswer: 'tidys',
                explanation: 'مع الفعل المنتهي بحرف ساكن ثم y، بنحوّل y إلى ies.'
              }
            ]
          })
        }
      })
    };
  };

  try {
    const lessons = JSON.parse(readFileSync(new URL('./lessons.json', import.meta.url), 'utf8'));
    const lesson = lessons.grade_3_secondary.lessons.find(item => item.id === 'lesson_3');
    const result = await evaluateStudentTask(lesson, [
      'Studies',
      'enjoys',
      'Cries',
      'Finishes',
      'Drive',
      'Helps',
      'tidys',
      'Shares',
      'Studies',
      'Carries'
    ].join('\n'));

    assert.equal(result.allCorrect, false);
    assert.deepEqual(result.answeredQuestionNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(result.correctQuestionNumbers, [1, 2, 3, 4, 6, 8, 9, 10]);
    assert.deepEqual(result.incorrectAnswers.map(answer => answer.questionNumber), [5, 7]);
    assert.equal(result.correctedAnswers, undefined);

    const retriedResult = await evaluateStudentTask(
      lesson,
      [
        'Studies',
        'enjoys',
        'Cries',
        'Finishes',
        'Drive',
        'Helps',
        'tidys',
        'Shares',
        'Studies',
        'Carries'
      ].join('\n'),
      'الطالب',
      { pendingQuestionNumbers: [2, 3, 4, 5, 6, 7, 8, 9, 10] }
    );
    assert.deepEqual(retriedResult.answeredQuestionNumbers, [2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(retriedResult.correctQuestionNumbers, [2, 3, 4, 6, 8, 9, 10]);
    assert.deepEqual(retriedResult.incorrectAnswers.map(answer => answer.questionNumber), [5, 7]);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading does not shift explicitly numbered answers to matching question keys', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async () => {
    throw new Error('Exactly recognized answer-number mismatches must not call an AI grader.');
  };

  try {
    const lessons = JSON.parse(readFileSync(new URL('./lessons.json', import.meta.url), 'utf8'));
    const lesson = lessons.grade_3_secondary.lessons.find(item => item.id === 'lesson_3');
    const result = await evaluateStudentTask(lesson, [
      '1. Studies',
      '2. enjoys',
      '3. Cries',
      '4. drives',
      '5. helps',
      '6. tidies',
      '8. Shares',
      '9. Studies',
      '10. carries'
    ].join('\n'));

    assert.deepEqual(result.answeredQuestionNumbers, [1, 2, 3, 4, 5, 6, 8, 9, 10]);
    assert.deepEqual(result.correctQuestionNumbers, [1, 2, 3, 8, 9, 10]);
    assert.deepEqual(result.incorrectAnswers.map(answer => answer.questionNumber), [4, 5, 6]);
    assert.equal(result.allCorrect, false);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading accepts minor numbered spelling mistakes and returns the correct spelling', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async () => {
    throw new Error('Unambiguous minor spelling mistakes must not require AI grading.');
  };

  try {
    const result = await evaluateStudentTask({
      taskMessage: 'Answer the questions about the author.',
      answerKey: [
        'Robert Louis Stevenson',
        'Stephen Colbourn',
        'Edinburgh / Scotland',
        'Samoa',
        'It was warm there'
      ]
    }, [
      '1: Robert Louis Stevensn',
      '2: Stephen Colborn',
      '3: Edinbugh / Scotland',
      '4: Samoaa',
      '5: It was warm there'
    ].join('\n'));

    assert.deepEqual(result, {
      isTaskSubmission: true,
      allCorrect: true,
      answeredQuestionNumbers: [1, 2, 3, 4, 5],
      correctQuestionNumbers: [1, 2, 3, 4, 5],
      uncertainQuestionNumbers: [],
      incorrectAnswers: [],
      correctedAnswers: [
        { questionNumber: 1, correctSpelling: 'Robert Louis Stevenson' },
        { questionNumber: 2, correctSpelling: 'Stephen Colbourn' },
        { questionNumber: 3, correctSpelling: 'Edinburgh / Scotland' },
        { questionNumber: 4, correctSpelling: 'Samoa' }
      ],
      feedback: 'صحيح، ممتاز.'
    });
    const unnumberedResult = await evaluateStudentTask({
      taskMessage: 'Where did Stevenson die?',
      answerKey: ['Samoa']
    }, 'Samoaa');
    assert.deepEqual(unnumberedResult.correctedAnswers, [
      { questionNumber: 1, correctSpelling: 'Samoa' }
    ]);
    assert.deepEqual(unnumberedResult.correctQuestionNumbers, [1]);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading accepts completed questions copied with their matching verb hints', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async () => {
    throw new Error('Matching completed questions should not require AI grading.');
  };

  try {
    const questions = [
      'What does Ahmed eat for breakfast every morning?',
      'Where does Sara study English after school?',
      'When does your father start work every day?',
      'Does Ali play football on Fridays?',
      'Why does the teacher explain the lesson again?',
      'What time does your sister get up every morning?',
      'How does Hassan go to school every day?',
      'Does the bus stop near your house every morning?',
      'Where does Mary do her homework?',
      'How often does your brother clean his room?'
    ];
    const verbs = [
      'eat', 'study', 'start', 'play', 'explain',
      'get', 'go', 'stop', 'do', 'clean'
    ];
    const answerKey = questions.map((question, index) => `${index + 1}: ${question}`);
    const submission = questions.map((question, index) =>
      `${index + 1}. ${question.replace(/\bdoes\b/gi, 'Does')} (${verbs[index]})`
    ).join('\n');

    const result = await evaluateStudentTask({
      taskMessage: 'Complete each question using the present simple.',
      answerKey
    }, submission);

    assert.equal(result.isTaskSubmission, true);
    assert.equal(result.allCorrect, true);
    assert.deepEqual(result.answeredQuestionNumbers, answerKey.map((_, index) => index + 1));
    assert.deepEqual(result.correctQuestionNumbers, answerKey.map((_, index) => index + 1));
    assert.deepEqual(result.uncertainQuestionNumbers, []);
    assert.deepEqual(result.incorrectAnswers, []);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading accepts obvious spelling typos before sending remaining answers to AI', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const prompt = body.messages.at(-1).content;
    assert.doesNotMatch(prompt, /expectedAnswer":"practicing"/);
    assert.match(prompt, /expectedAnswer":"postponing"/);
    assert.ok(prompt.includes('STUDENT: "9/postpone"'));
    assert.doesNotMatch(prompt, /2\/do/);
    assert.doesNotMatch(prompt, /8\/use/);
    return {
      ok: true,
      json: async () => ({
        message: {
          content: JSON.stringify({
            isTaskSubmission: true,
            allCorrect: false,
            answeredQuestionNumbers: [9],
            correctQuestionNumbers: [],
            uncertainQuestionNumbers: [],
            incorrectAnswers: [
              {
                questionNumber: 9,
                studentAnswer: 'postpone',
                explanation: 'بعد suggest بنستخدم الفعل بصيغة ing.'
              }
            ]
          })
        }
      })
    };
  };

  try {
    const answerKey = [
      '1: practicing — also accepted: practising',
      '2: do',
      '3: visit',
      '4: playing',
      '5: meeting',
      '6: clean',
      '7: doing',
      '8: use',
      '9: postponing',
      '10: run',
      '11: waiting',
      '12: play'
    ];
    const result = await evaluateStudentTask({
      taskMessage: 'Complete each sentence with the correct form.',
      answerKey
    }, [
      '1/practiceing',
      '2/do',
      '3/visit',
      '4/playing',
      '5/meeting',
      '6/clean',
      '7/doing',
      '8/use',
      '9/postpone',
      '10/run',
      '11/waiting',
      '12/play'
    ].join('\n'));

    assert.deepEqual(result.answeredQuestionNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.deepEqual(result.correctQuestionNumbers, [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12]);
    assert.deepEqual(result.uncertainQuestionNumbers, []);
    assert.deepEqual(result.incorrectAnswers.map(answer => answer.questionNumber), [9]);
    assert.deepEqual(result.correctedAnswers, [
      { questionNumber: 1, correctSpelling: 'practicing' }
    ]);
    assert.equal(result.allCorrect, false);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading keeps uncertain answers pending instead of reporting them wrong', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  let gradingRequest = '';
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  globalThis.fetch = async (_url, options) => {
    gradingRequest = options.body;
    return {
      ok: true,
      json: async () => ({
        message: {
          content: JSON.stringify({
            isTaskSubmission: true,
            allCorrect: false,
            answeredQuestionNumbers: [1],
            correctQuestionNumbers: [],
            uncertainQuestionNumbers: [1],
            incorrectAnswers: []
          })
        }
      })
    };
  };

  try {
    const result = await evaluateStudentTask({
      taskMessage: 'Answer question 1.',
      sourceNotes: 'The video says the plant needs sunlight and water.',
      answerKey: ['an answer']
    }, 'a possibly equivalent answer');
    assert.deepEqual(result.answeredQuestionNumbers, [1]);
    assert.deepEqual(result.correctQuestionNumbers, []);
    assert.deepEqual(result.uncertainQuestionNumbers, [1]);
    assert.deepEqual(result.incorrectAnswers, []);
    assert.match(result.feedback, /ما اعتبرتها غلط/);
    assert.match(gradingRequest, /The video says the plant needs sunlight and water/);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
  }
});

test('task grading refuses to use an unconfigured answer key', async () => {
  await assert.rejects(evaluateStudentTask({
    title: 'Unconfigured lesson',
    taskMessage: 'Answer the question.',
    answerKey: []
  }, 'An answer'), /without configured questions and an answer key/);
});

test('sanitizes bracketed video and exercise placeholders from AI response text', () => {
  assert.equal(
    sanitizeClientResponseText('أهلاً بيك يا وعد! [فيديو الشرح] بالتوفيق إن شاء الله'),
    'أهلاً بيك يا وعد!  بالتوفيق إن شاء الله'
  );
  assert.equal(
    sanitizeClientResponseText('حاضر من عيوني [يتم إرسال الفيديو] شوفي وقولي لي رأيك'),
    'حاضر من عيوني  شوفي وقولي لي رأيك'
  );
  assert.equal(
    sanitizeClientResponseText('تمام يا مازن [أرسل هنا التمارين الخاصة بالدرس]'),
    'تمام يا مازن'
  );
  assert.equal(
    sanitizeClientResponseText('[فيديو الشرح]'),
    ''
  );
});

test('returning student prompt explicitly forbids asking for grade or stage', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  const jid = 'returning-student-check@s.whatsapp.net';
  historyManager.history[jid] = [
    { role: 'client', text: 'السلام عليكم يا مستر مازن' },
    { role: 'agent', text: 'و عليكم السلام ورحمة الله وبركاته، مرحب بيك يا بطل' }
  ];

  let interceptedPrompt = '';
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    interceptedPrompt = body.messages.find(m => m.role === 'user').content;
    return {
      ok: true,
      json: async () => ({ message: { content: 'أهلاً بيك يا غالي' } })
    };
  };

  try {
    const reply = await generateClientResponse(
      jid,
      'Ahmed',
      'كيفك يا مستر؟ جاهز للمذاكرة اليوم',
      [],
      null,
      false,
      false,
      null,
      null,
      null,
      true
    );
    assert.equal(reply, 'أهلاً بيك يا غالي');
    assert.match(interceptedPrompt, /=== STUDENT RELATIONSHIP: RETURNING STUDENT/);
    assert.match(interceptedPrompt, /ممنوع منعاً باتاً سؤالهم عن صفهم أو مرحلتهم الدراسية/);
    assert.match(interceptedPrompt, /NEVER ask a returning student or anyone with prior conversation history about their grade or stage/);
    assert.doesNotMatch(interceptedPrompt, /=== FIRST-REPLY LESSON ONBOARDING ===/);
    assert.doesNotMatch(interceptedPrompt, /=== NEW STUDENT WELCOME ===/);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
    delete historyManager.history[jid];
  }
});

test('new student AI context uses the default grade without asking for it', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  const jid = 'default-grade-student@s.whatsapp.net';
  let interceptedPrompt = '';
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    interceptedPrompt = body.messages.find(message => message.role === 'user').content;
    return {
      ok: true,
      json: async () => ({ message: { content: 'أهلاً بيك' } })
    };
  };

  try {
    await generateClientResponse(jid, 'New Student', 'السلام عليكم');
    assert.match(interceptedPrompt, /Assigned Grade \/ Stage: grade_3_secondary/);
    assert.match(interceptedPrompt, /=== YEAR 3 SECONDARY ENGLISH CURRICULUM ===/);
    assert.match(interceptedPrompt, /If their grade is known, do not ask a question/);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
    delete historyManager.history[jid];
  }
});

test('AI prompt restores conversation context from both linked phone and LID histories', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  const phoneJid = '249000000040@s.whatsapp.net';
  const lidJid = '100000000000040@lid';
  const previousPhoneContact = historyManager.contacts[phoneJid];
  const previousLidContact = historyManager.contacts[lidJid];
  const previousPhoneHistory = historyManager.history[phoneJid];
  const previousLidHistory = historyManager.history[lidJid];
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  historyManager.contacts[phoneJid] = { jid: phoneJid, phoneJid, name: 'Student Es', isEs: true };
  historyManager.contacts[lidJid] = { jid: lidJid, phoneJid, name: 'Student Es', isEs: true };
  historyManager.history[phoneJid] = [
    { id: 'phone-old', role: 'client', text: 'I am studying grade three secondary.', timestamp: 1_700_000_000_000 },
    { id: 'phone-reply', role: 'agent', text: 'We practiced the past tense last week.', timestamp: 1_700_000_001_000 }
  ];
  historyManager.history[lidJid] = [
    { id: 'lid-latest', role: 'client', text: 'I got the last exercise wrong.', timestamp: 1_700_000_002_000 }
  ];

  let interceptedPrompt = '';
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    interceptedPrompt = body.messages.find(message => message.role === 'user').content;
    return {
      ok: true,
      json: async () => ({ message: { content: 'Let’s review the exercise together.' } })
    };
  };

  try {
    const reply = await generateClientResponse(
      lidJid,
      'Student Es',
      'I got the last exercise wrong.',
      [],
      null,
      false,
      false,
      phoneJid
    );
    assert.equal(reply, 'Let’s review the exercise together.');
    assert.ok(interceptedPrompt.indexOf('I am studying grade three secondary.') <
      interceptedPrompt.indexOf('We practiced the past tense last week.'));
    assert.ok(interceptedPrompt.indexOf('We practiced the past tense last week.') <
      interceptedPrompt.indexOf('I got the last exercise wrong.'));
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
    if (previousPhoneContact) historyManager.contacts[phoneJid] = previousPhoneContact;
    else delete historyManager.contacts[phoneJid];
    if (previousLidContact) historyManager.contacts[lidJid] = previousLidContact;
    else delete historyManager.contacts[lidJid];
    if (previousPhoneHistory) historyManager.history[phoneJid] = previousPhoneHistory;
    else delete historyManager.history[phoneJid];
    if (previousLidHistory) historyManager.history[lidJid] = previousLidHistory;
    else delete historyManager.history[lidJid];
  }
});

test('new student without known grade is asked for stage while returning student is not', async () => {
  const previousKeys = [...config.geminiApiKeys];
  const previousFetch = globalThis.fetch;
  config.geminiApiKeys.splice(0, config.geminiApiKeys.length);
  const newJid = 'brand-new-student@s.whatsapp.net';
  delete historyManager.history[newJid];

  let interceptedPrompt = '';
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    interceptedPrompt = body.messages.find(m => m.role === 'user').content;
    return {
      ok: true,
      json: async () => ({ message: { content: 'أهلاً بيك' } })
    };
  };

  try {
    // New student first message
    await generateClientResponse(
      newJid,
      'New Student',
      'السلام عليكم',
      [],
      null,
      false,
      false,
      null,
      null,
      null,
      false
    );
    assert.match(interceptedPrompt, /ask only which grade and stage they are in/i);
    assert.doesNotMatch(interceptedPrompt, /RETURNING STUDENT/);
  } finally {
    config.geminiApiKeys.splice(0, config.geminiApiKeys.length, ...previousKeys);
    globalThis.fetch = previousFetch;
    delete historyManager.history[newJid];
  }
});
