// Starter notebooks. "main" and "saver" mean the two brains picked in Settings.
const cell = (id, title, type = 'ask', extra = {}) => ({ id, md: id, title, type, brain: 'main', harness: 'api', provider: '', model: '', effort: 'default', perm: 'read', ...extra });

const AI = (goal) => `# Shared rules (AI.md)\n\nEvery step reads this file.\n\n## Goal\n${goal}\n\n## Rules\n- Say what you are unsure about.\n- Keep answers short and clear.\n\n## Highlights\n`;

export const TEMPLATES = [
  { id: 'blank', name: 'Blank notebook', blurb: 'One empty step', build: () => ({ aimd: AI('Describe the goal here.'), cells: [cell('c1', 'First step')], mds: { c1: '' } }) },
  {
    id: 'story', name: 'Write, check, improve', blurb: 'A story, a checker, a better story',
    build: () => ({
      aimd: AI('Write a story a five year old would love.'),
      cells: [cell('c1', 'Write'), cell('c2', 'Check', 'check', { target: 'c1' }), cell('c3', 'Improve')],
      mds: { c1: 'Write a short story about a friendly robot who learns to share.', c2: 'The story must be kind, under 150 words, and have a happy ending.', c3: 'Rewrite the story so it fixes every problem found.\n\nStory: @step1\n\nProblems: @step2' },
    }),
  },
  {
    id: 'research', name: 'Research team', blurb: 'Plan, two researchers, one summary',
    build: () => ({
      aimd: AI('Answer one question well, with the weak points named.'),
      cells: [cell('c1', 'Plan', 'ask', { brain: 'saver' }), cell('c2', 'For', 'ask'), cell('c3', 'Against', 'ask'), cell('c4', 'Verdict', 'ask', { effort: 'high' })],
      mds: { c1: 'Question: should a small shop accept card payments only?\nList the 4 facts we need to decide.', c2: 'Make the strongest case for. Use @step1.', c3: 'Make the strongest case against. Use @step1.', c4: 'Weigh both sides and give a decision in 5 lines.\n\nFor: @step2\n\nAgainst: @step3' },
    }),
  },
  {
    id: 'website', name: 'Build a small web page', blurb: 'Plan, build with a coding agent, review',
    build: () => ({
      aimd: AI('A one-page website for a corner bakery.'),
      cells: [cell('c1', 'Plan', 'ask'), cell('c2', 'Build', 'ask', { perm: 'edit' }), cell('c3', 'Review', 'check', { target: 'c2' })],
      mds: { c1: 'Plan the page: sections, words, colours. Short list.', c2: 'Create index.html for this plan. One file, no libraries.\n\n@step1\n\nIf you cannot write files, reply with the full HTML.', c3: 'The page must have a headline, opening hours and an address placeholder, and must work on a phone.' },
    }),
  },
];
