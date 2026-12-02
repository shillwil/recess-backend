// End-to-end tests of generateProgram's Gemini call path: model fallback,
// retry classification, error codes, and failure logging. The Gemini SDK,
// database and downstream services are mocked.

const mockGenerateContent = jest.fn();
const mockGetGenerativeModel = jest.fn((_params: any, _opts?: any) => ({ generateContent: mockGenerateContent }));

jest.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn().mockImplementation(() => ({
    getGenerativeModel: mockGetGenerativeModel,
  })),
}));

const mockInsertValues = jest.fn().mockResolvedValue(undefined);
const mockCatalogRows = [
  {
    id: 'ex-1',
    name: 'Barbell Bench Press',
    primaryMuscles: ['chest'],
    secondaryMuscles: ['triceps'],
    equipment: 'barbell',
    movementPattern: 'push',
    exerciseType: 'compound',
  },
];

jest.mock('../db', () => ({
  db: {
    select: jest.fn(() => ({ from: jest.fn().mockResolvedValue(mockCatalogRows) })),
    insert: jest.fn(() => ({ values: mockInsertValues })),
    update: jest.fn(),
  },
}));

jest.mock('../db/schema', () => ({
  users: {},
  exercises: {},
  aiGenerationLogs: {},
  workoutPrograms: {},
  userStrengthProfiles: {},
}));

jest.mock('./templateService', () => ({
  createTemplate: jest.fn(async (_userId: string, data: any) => ({ id: `tpl-${data.name}`, name: data.name })),
  getTemplatesByIds: jest.fn(),
  updateTemplateExercises: jest.fn(),
}));

jest.mock('./programService', () => ({
  createProgram: jest.fn(async (_userId: string, data: any) => ({
    id: 'prog-1',
    name: data.name,
    description: data.description ?? null,
    daysPerWeek: data.daysPerWeek,
    durationWeeks: data.durationWeeks ?? null,
  })),
  isTemplateUsedInActivePrograms: jest.fn(),
}));

jest.mock('./trainingHistoryService', () => ({
  getTrainingHistorySummary: jest.fn(),
  getProgressTrends: jest.fn(),
  formatProgressTrendsForPrompt: jest.fn(),
}));

jest.mock('./strengthProfileService', () => ({
  getStrengthProfile: jest.fn(),
  upsertStrengthProfile: jest.fn(),
  formatStrengthDataForPrompt: jest.fn(),
}));

jest.mock('../utils/errorResponse', () => ({
  logError: jest.fn(),
  logInfo: jest.fn(),
  logWarn: jest.fn(),
}));

import { generateProgram, AiGenerationError, computeBackoffMs, parseGeminiResponse } from './aiService';
import { aiConfig, buildModelChain, DEFAULT_GEMINI_MODEL } from '../config/ai';
import { classifyGeminiError, clientErrorFor, GeminiResponseError } from './aiErrors';
import { createProgram } from './programService';
import { logError } from '../utils/errorResponse';

// Mirrors the SDK's GoogleGenerativeAIFetchError shape (status + errorDetails).
class GoogleGenerativeAIFetchError extends Error {
  status: number;
  statusText: string;
  errorDetails?: unknown;
  constructor(status: number, statusText: string, message: string, errorDetails?: unknown) {
    super(`[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/x:generateContent: [${status} ${statusText}] ${message}`);
    this.status = status;
    this.statusText = statusText;
    this.errorDetails = errorDetails;
  }
}
class GoogleGenerativeAIResponseError extends Error {}

const validProgram = {
  programName: 'Test Program',
  programDescription: 'A test program',
  durationWeeks: 8,
  workouts: [
    {
      dayNumber: 1,
      dayLabel: 'Push',
      templateName: 'Push Day',
      templateDescription: 'Push',
      exercises: [
        { exerciseId: 'ex-1', orderIndex: 0, warmupSets: 1, workingSets: 3, targetReps: '8-10', restSeconds: 120, notes: '' },
      ],
    },
  ],
};

function okResponse(body: unknown, finishReason = 'STOP') {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    response: {
      text: () => text,
      candidates: [{ finishReason }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
    },
  };
}

const input = {
  inspirationSource: 'Jeff Nippard',
  daysPerWeek: 1,
  sessionDurationMinutes: 60,
  experienceLevel: 'intermediate',
  goal: 'hypertrophy',
  equipment: ['barbell'],
  useTrainingHistory: false,
};

const modelsCalled = () => mockGetGenerativeModel.mock.calls.map(c => c[0].model);
const loggedErrorMessage = () => mockInsertValues.mock.calls[mockInsertValues.mock.calls.length - 1][0].errorMessage as string;

async function expectFailure(): Promise<AiGenerationError> {
  try {
    await generateProgram('user-1', input, 'req_test_123');
  } catch (e) {
    expect(e).toBeInstanceOf(AiGenerationError);
    return e as AiGenerationError;
  }
  throw new Error('expected generateProgram to throw');
}

const originalConfig = { ...aiConfig.gemini };

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(aiConfig.gemini, {
    ...originalConfig,
    apiKey: 'test-key',
    model: 'gemini-primary',
    fallbackModels: ['gemini-fallback-1', 'gemini-fallback-2'],
    maxRetries: 2,
    retryBaseDelayMs: 0,
    requestTimeoutMs: 5000,
    totalDeadlineMs: 60000,
  });
});

afterAll(() => {
  Object.assign(aiConfig.gemini, originalConfig);
});

describe('AI config defaults', () => {
  it('does not default to a preview model id', () => {
    expect(DEFAULT_GEMINI_MODEL).not.toMatch(/preview/);
  });

  it('buildModelChain puts primary first and de-duplicates', () => {
    expect(buildModelChain('a', ['b', 'a', ' c ', ''])).toEqual(['a', 'b', 'c']);
  });
});

describe('generateProgram — Gemini call path', () => {
  it('succeeds on the primary model and reports it', async () => {
    mockGenerateContent.mockResolvedValueOnce(okResponse(validProgram));

    const result = await generateProgram('user-1', input, 'req_test_123');

    expect(result.generation.model).toBe('gemini-primary');
    expect(modelsCalled()).toEqual(['gemini-primary']);
    expect(mockGetGenerativeModel.mock.calls[0][0].generationConfig.responseMimeType).toBe('application/json');
    expect((createProgram as jest.Mock).mock.calls[0][1].aiModel).toBe('gemini-primary');
    expect(mockInsertValues.mock.calls[0][0].success).toBe(true);
  });

  it('falls back to the next model when the primary returns 404 (retired model id)', async () => {
    mockGenerateContent
      .mockRejectedValueOnce(new GoogleGenerativeAIFetchError(404, 'Not Found', 'models/gemini-primary is not found for API version v1beta'))
      .mockResolvedValueOnce(okResponse(validProgram));

    const result = await generateProgram('user-1', input, 'req_test_123');

    expect(modelsCalled()).toEqual(['gemini-primary', 'gemini-fallback-1']);
    expect(result.generation.model).toBe('gemini-fallback-1');
    expect((createProgram as jest.Mock).mock.calls[0][1].aiModel).toBe('gemini-fallback-1');
  });

  it('returns AI_MODEL_UNAVAILABLE when every model in the chain 404s, and logs the real error', async () => {
    mockGenerateContent.mockRejectedValue(new GoogleGenerativeAIFetchError(404, 'Not Found', 'model not found'));

    const err = await expectFailure();

    expect(modelsCalled()).toEqual(['gemini-primary', 'gemini-fallback-1', 'gemini-fallback-2']);
    expect(err.code).toBe('AI_MODEL_UNAVAILABLE');
    expect(err.statusCode).toBe(503);
    expect(err.retryable).toBe(false);
    expect(err.message).not.toMatch(/404|gemini/i);

    const logged = loggedErrorMessage();
    expect(logged).toContain('[AI_MODEL_UNAVAILABLE]');
    expect(logged).toContain('status=404');
    expect(logged).toContain('model=gemini-fallback-2');
    expect(logged).toContain('correlationId=req_test_123');
    expect(logged).toContain('modelsTried=gemini-primary,gemini-fallback-1,gemini-fallback-2');
    expect(logError).toHaveBeenCalledWith(
      'aiService.generateProgram',
      expect.any(Error),
      'req_test_123',
      expect.objectContaining({ aiErrorCode: 'AI_MODEL_UNAVAILABLE', upstreamStatus: 404 })
    );
  });

  it('fails immediately on an invalid API key without retrying or switching models', async () => {
    mockGenerateContent.mockRejectedValue(
      new GoogleGenerativeAIFetchError(400, 'Bad Request', 'API key not valid. Please pass a valid API key.', [{ reason: 'API_KEY_INVALID' }])
    );

    const err = await expectFailure();

    expect(mockGenerateContent).toHaveBeenCalledTimes(1);
    expect(err.code).toBe('AI_AUTH_FAILED');
    expect(err.retryable).toBe(false);
    expect(loggedErrorMessage()).toContain('status=400');
  });

  it('fails immediately on 403 without retrying', async () => {
    mockGenerateContent.mockRejectedValue(new GoogleGenerativeAIFetchError(403, 'Forbidden', 'Permission denied'));

    const err = await expectFailure();

    expect(mockGenerateContent).toHaveBeenCalledTimes(1);
    expect(err.code).toBe('AI_AUTH_FAILED');
  });

  it('fails immediately with AI_NOT_CONFIGURED when GEMINI_API_KEY is missing', async () => {
    aiConfig.gemini.apiKey = '';

    const err = await expectFailure();

    expect(mockGenerateContent).not.toHaveBeenCalled();
    expect(err.code).toBe('AI_NOT_CONFIGURED');
    expect(loggedErrorMessage()).toContain('[AI_NOT_CONFIGURED]');
  });

  it('backs off and retries the same model once on 429, then succeeds', async () => {
    mockGenerateContent
      .mockRejectedValueOnce(new GoogleGenerativeAIFetchError(429, 'Too Many Requests', 'Resource has been exhausted'))
      .mockResolvedValueOnce(okResponse(validProgram));

    const result = await generateProgram('user-1', input, 'req_test_123');

    expect(modelsCalled()).toEqual(['gemini-primary', 'gemini-primary']);
    expect(result.generation.model).toBe('gemini-primary');
  });

  it('falls back to the next model after two transient failures (429 / 503) on one model', async () => {
    mockGenerateContent
      .mockRejectedValueOnce(new GoogleGenerativeAIFetchError(429, 'Too Many Requests', 'Resource has been exhausted'))
      .mockRejectedValueOnce(new GoogleGenerativeAIFetchError(503, 'Service Unavailable', 'The model is overloaded'))
      .mockResolvedValueOnce(okResponse(validProgram));

    const result = await generateProgram('user-1', input, 'req_test_123');

    expect(modelsCalled()).toEqual(['gemini-primary', 'gemini-primary', 'gemini-fallback-1']);
    expect(result.generation.model).toBe('gemini-fallback-1');
  });

  it('skips straight to the next model when a 429 asks for a longer wait than the backoff cap', async () => {
    mockGenerateContent
      .mockRejectedValueOnce(new GoogleGenerativeAIFetchError(429, 'Too Many', 'x', [
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3600s' },
      ]))
      .mockResolvedValueOnce(okResponse(validProgram));

    const result = await generateProgram('user-1', input, 'req_test_123');

    expect(modelsCalled()).toEqual(['gemini-primary', 'gemini-fallback-1']);
    expect(result.generation.model).toBe('gemini-fallback-1');
  });

  it('returns AI_UPSTREAM_RATE_LIMITED (retryable) after every model keeps returning 429', async () => {
    mockGenerateContent.mockRejectedValue(new GoogleGenerativeAIFetchError(429, 'Too Many Requests', 'Resource has been exhausted'));

    const err = await expectFailure();

    // Two tries on each model that has a fallback behind it, then the last attempt on the final model.
    expect(modelsCalled()).toEqual([
      'gemini-primary', 'gemini-primary',
      'gemini-fallback-1', 'gemini-fallback-1',
      'gemini-fallback-2',
    ]);
    expect(err.code).toBe('AI_UPSTREAM_RATE_LIMITED');
    expect(err.retryable).toBe(true);
    expect(loggedErrorMessage()).toContain('status=429');
  });

  it('retries with a corrective prompt when the response is not valid JSON, then succeeds', async () => {
    mockGenerateContent
      .mockResolvedValueOnce(okResponse('{"programName": "Trunc'))
      .mockResolvedValueOnce(okResponse(validProgram));

    const result = await generateProgram('user-1', input, 'req_test_123');

    expect(result.program.name).toBe('Test Program');
    const secondPrompt = mockGenerateContent.mock.calls[1][0] as string;
    expect(secondPrompt).toContain('AI_RESPONSE_INVALID');
  });

  it('keeps the legacy message for unparseable responses on every attempt, with code AI_RESPONSE_INVALID', async () => {
    mockGenerateContent.mockResolvedValue(okResponse('not json at all'));

    const err = await expectFailure();

    expect(mockGenerateContent).toHaveBeenCalledTimes(3);
    expect(err.code).toBe('AI_RESPONSE_INVALID');
    expect(err.message).toBe('Program generation failed. Please try again.');
    expect(err.statusCode).toBe(502);
    expect(err.retryable).toBe(true);
  });

  it('classifies MAX_TOKENS truncation as AI_RESPONSE_TRUNCATED', async () => {
    mockGenerateContent.mockResolvedValue(okResponse('{"programName": "x"', 'MAX_TOKENS'));

    const err = await expectFailure();

    expect(err.code).toBe('AI_RESPONSE_TRUNCATED');
    expect(loggedErrorMessage()).toContain('MAX_TOKENS');
  });

  it('classifies safety blocks as AI_RESPONSE_BLOCKED', async () => {
    mockGenerateContent.mockResolvedValue({
      response: {
        text: () => { throw new GoogleGenerativeAIResponseError('Candidate was blocked due to SAFETY'); },
        candidates: [{ finishReason: 'SAFETY' }],
      },
    });

    const err = await expectFailure();

    expect(err.code).toBe('AI_RESPONSE_BLOCKED');
  });

  it('does not retry timeouts', async () => {
    const abort = new Error('Request aborted when fetching ...');
    abort.name = 'AbortError';
    mockGenerateContent.mockRejectedValue(abort);

    const err = await expectFailure();

    expect(mockGenerateContent).toHaveBeenCalledTimes(1);
    expect(err.code).toBe('AI_TIMEOUT');
    expect(err.statusCode).toBe(503);
    expect(err.message).toBe('Generation is taking longer than expected. Please try again.');
  });

  it('keeps the legacy validation-failure message with code AI_VALIDATION_FAILED', async () => {
    mockGenerateContent.mockResolvedValue(okResponse({ ...validProgram, workouts: [] }));

    const err = await expectFailure();

    expect(mockGenerateContent).toHaveBeenCalledTimes(3);
    expect(err.code).toBe('AI_VALIDATION_FAILED');
    expect(err.message).toBe("We couldn't generate a program right now. Please try again.");
    expect(loggedErrorMessage()).toContain('[AI_VALIDATION_FAILED]');
  });
});

describe('classifyGeminiError', () => {
  it('maps HTTP statuses to codes', () => {
    expect(classifyGeminiError(new GoogleGenerativeAIFetchError(404, 'Not Found', 'x')).code).toBe('AI_MODEL_UNAVAILABLE');
    expect(classifyGeminiError(new GoogleGenerativeAIFetchError(401, 'Unauthorized', 'x')).code).toBe('AI_AUTH_FAILED');
    expect(classifyGeminiError(new GoogleGenerativeAIFetchError(429, 'Too Many', 'x')).code).toBe('AI_UPSTREAM_RATE_LIMITED');
    expect(classifyGeminiError(new GoogleGenerativeAIFetchError(500, 'Internal', 'x')).code).toBe('AI_UPSTREAM_UNAVAILABLE');
    expect(classifyGeminiError(new GoogleGenerativeAIFetchError(400, 'Bad Request', 'Invalid argument')).code).toBe('AI_BAD_REQUEST');
  });

  it('reads the server-suggested retry delay on 429', () => {
    const c = classifyGeminiError(new GoogleGenerativeAIFetchError(429, 'Too Many', 'x', [
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7s' },
    ]));
    expect(c.retryAfterMs).toBe(7000);
  });

  it('treats network failures as transient', () => {
    expect(classifyGeminiError(new Error('[GoogleGenerativeAI Error]: Error fetching from https://x: fetch failed')).code)
      .toBe('AI_UPSTREAM_UNAVAILABLE');
  });

  it('maps SyntaxError and GeminiResponseError', () => {
    expect(classifyGeminiError(new SyntaxError('Unexpected end of JSON input')).code).toBe('AI_RESPONSE_INVALID');
    expect(classifyGeminiError(new GeminiResponseError('AI_RESPONSE_TRUNCATED', 'x')).code).toBe('AI_RESPONSE_TRUNCATED');
  });

  it('never exposes upstream detail in client messages', () => {
    for (const code of ['AI_MODEL_UNAVAILABLE', 'AI_AUTH_FAILED', 'AI_NOT_CONFIGURED'] as const) {
      expect(clientErrorFor(code).message).not.toMatch(/gemini|key|404|model/i);
    }
  });
});

describe('helpers', () => {
  it('computeBackoffMs grows exponentially and is capped', () => {
    expect(computeBackoffMs(1, 1000)).toBe(1000);
    expect(computeBackoffMs(2, 1000)).toBe(2000);
    expect(computeBackoffMs(1, 1000, 3000)).toBe(3000);
    expect(computeBackoffMs(1, 1000, 60_000)).toBe(10_000);
  });

  it('parseGeminiResponse tolerates prose around the JSON object', () => {
    expect(parseGeminiResponse('Here you go:\n{"a": 1}\nThanks')).toEqual({ a: 1 });
    expect(() => parseGeminiResponse('nope')).toThrow(SyntaxError);
  });
});
