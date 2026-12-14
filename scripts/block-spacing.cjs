const { doc, util } = require('prettier');
const { printers } = require('prettier/plugins/estree');

const bodyTypes = ['Program', 'BlockStatement', 'ClassBody', 'TSInterfaceBody'];

const functionTypes = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

function isImport(node) {

  return (
    node.type === 'ImportDeclaration' ||
    (node.type === 'VariableDeclaration' && node.declarations[0].init?.callee?.name === 'require')
  );
}

function receiver(statement, text) {

  const { callee, left } = statement.expression;

  const object = callee?.object ?? left?.object;

  return object && text.slice(...object.range);
}

function canGroup(previous, current, inControlFlow, text) {

  if (isImport(previous) && isImport(current)) {
    return true;
  }

  if (previous.type !== current.type) {
    return false;
  }

  if (current.type === 'TSPropertySignature') {
    return true;
  }

  if (current.type === 'VariableDeclaration') {
    return previous.kind === 'let' && current.kind === 'let';
  }

  if (current.type === 'ExpressionStatement') {
    const target = receiver(previous, text);

    return inControlFlow || (target && target === receiver(current, text));
  }

  return false;
}

// Gap 0 is just inside the opening brace. Gap body.length is before the closing brace.
function requiredGaps(node, parent, grandparent, text) {

  const gaps = new Set();

  const inFunction = functionTypes.has(parent?.type);

  const inControlFlow = node.type === 'BlockStatement' && !inFunction;

  const inTry = parent?.type === 'TryStatement' || parent?.type === 'CatchClause';

  if (node.type === 'ClassBody' || inFunction || inTry) {
    gaps.add(0);
  }

  for (let index = 1; index < node.body.length; index++) {
    const previous = node.body[index - 1];

    const current = node.body[index];

    if (!canGroup(previous, current, inControlFlow, text)) {
      gaps.add(index);
    }
  }

  if (parent?.block === node || (parent?.type === 'CatchClause' && grandparent?.finalizer)) {
    gaps.add(node.body.length);
  }

  return gaps;
}

function firstToken(sourceCode, next, previous) {

  // TypeScript places decorators on the declaration, before the export token.
  /** @type {{ range: [number, number] } | undefined} */
  const decorator = next.declaration?.decorators?.[0];

  const start = decorator && decorator.range[0] < next.range[0] ? decorator : next;

  // Keep a leading comment with its statement, and an inline comment with the previous one.
  return (
    sourceCode
      .getCommentsBefore(start)
      .find(
        (comment) =>
          comment.loc.start.line > previous.loc.end.line ||
          comment.loc.end.line === start.loc.start.line,
      ) ?? start
  );
}

const rule = {
  meta: {
    type: 'layout',
    fixable: 'whitespace',
    schema: [],
    messages: { blankLine: 'Expected one blank line before this line.' },
  },
  create({ sourceCode, report }) {

    function check(node) {

      if (!node.body.length) {
        return;
      }

      const gaps = requiredGaps(node, node.parent, node.parent?.parent, sourceCode.text);

      for (const index of gaps) {
        const previous = node.body[index - 1] ?? sourceCode.getFirstToken(node);

        const first =
          index < node.body.length
            ? firstToken(sourceCode, node.body[index], previous)
            : sourceCode.getLastToken(node);

        const last = sourceCode.getTokenBefore(first, { includeComments: true });

        const distance = first.loc.start.line - last.loc.end.line;

        if (distance === 2) {
          continue;
        }

        report({
          node: first,
          messageId: 'blankLine',
          fix(fixer) {

            const line = sourceCode.lines[first.loc.start.line - 1];

            const indent = line.match(/^\s*/)[0];

            const extra =
              distance === 0 &&
              node.type !== 'Program' &&
              node.loc.start.line === first.loc.start.line &&
              index < node.body.length
                ? '  '
                : '';

            return fixer.replaceTextRange([last.range[1], first.range[0]], '\n\n' + indent + extra);
          },
        });
      }
    }

    return Object.fromEntries(bodyTypes.map((type) => [type, check]));
  },
};

/** @type {import('prettier').Printer} */
const printer = {
  ...printers.estree,
  print(path, options, print, args) {

    const { node, parent, grandparent } = path;

    if (!bodyTypes.includes(node.type) || !node.body.length) {
      return printers.estree.print(path, options, print, args);
    }

    const gaps = requiredGaps(node, parent, grandparent, options.originalText);

    function printChild(...args) {

      const child = print(...args);

      if (path.siblings !== node.body) {
        return child;
      }

      // Prettier already preserves a blank line between siblings, but strips edge padding.
      const before =
        gaps.has(path.index) &&
        (path.isFirst ||
          !util.isNextLineEmpty(options.originalText, options.locEnd(path.previous)));

      const after = path.isLast && gaps.has(node.body.length);

      return before || after
        ? [before ? doc.builders.hardline : '', child, after ? doc.builders.hardline : '']
        : child;
    }

    return printers.estree.print(path, options, printChild, args);
  },
};

module.exports = {
  rules: { 'block-spacing': rule },
  printers: { estree: printer },
};
