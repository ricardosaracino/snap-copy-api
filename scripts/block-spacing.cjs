const { doc, util } = require('prettier');
const { printers } = require('prettier/plugins/estree');

const bodyTypes = ['Program', 'BlockStatement', 'ClassBody', 'TSInterfaceBody'];

const listTypes = ['ObjectExpression', 'ArrayExpression'];

const functionTypes = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

// A comment can be the only content of a block without appearing in node.body.
function isEmptyBlock(node, text) {

  return (
    (node.type === 'BlockStatement' || node.type === 'ClassBody') &&
    node.body.length === 0 &&
    /^\{\s*\}$/.test(text.slice(...(node.range ?? [node.start, node.end])))
  );
}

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

// Only the decorator's options and their direct arrays belong to the module declaration.
function moduleEntries(node, decorator) {

  if (decorator?.type !== 'Decorator' || decorator.expression.callee?.name !== 'Module') {
    return;
  }

  const metadata = decorator.expression.arguments[0];

  if (metadata === node) {
    return node.properties;
  }

  if (metadata?.properties?.some((property) => property.value === node)) {
    return node.elements?.filter(Boolean);
  }
}

// Map each gap to its required newline count. The outer gaps sit just inside the braces.
function requiredGaps(node, parent, grandparent, text, entries) {

  const gaps = new Map();

  if (entries) {
    for (let index = 1; index < entries.length; index++) {
      gaps.set(index, 1);
    }

    return gaps;
  }

  const inFunction = functionTypes.has(parent?.type);

  const inControlFlow = node.type === 'BlockStatement' && !inFunction;

  const inTry = parent?.type === 'TryStatement' || parent?.type === 'CatchClause';

  if (node.type === 'ClassBody' || inFunction || inTry) {
    gaps.set(0, 2);
  }

  for (let index = 1; index < node.body.length; index++) {
    const previous = node.body[index - 1];

    const current = node.body[index];

    if (isImport(previous) && isImport(current)) {
      gaps.set(index, 1);
    } else if (!canGroup(previous, current, inControlFlow, text)) {
      gaps.set(index, 2);
    }
  }

  if (parent?.block === node || (parent?.type === 'CatchClause' && grandparent?.finalizer)) {
    gaps.set(node.body.length, 2);
  }

  return gaps;
}

// Prettier and Oxlint expose different paths to the enclosing decorator.
function spacing(node, parent, grandparent, decorator, text) {

  const entries = listTypes.includes(node.type) ? moduleEntries(node, decorator) : undefined;

  const items = entries ?? (bodyTypes.includes(node.type) ? node.body : undefined);

  if (!items?.length && !isEmptyBlock(node, text)) {
    return;
  }

  return {
    items,
    inModule: Boolean(entries),
    gaps: items.length ? requiredGaps(node, parent, grandparent, text, entries) : new Map([[0, 1]]),
  };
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
    messages: {
      blankLine: 'Expected one blank line before this line.',
      emptyBlock: 'Put the closing brace of an empty block on the next line.',
      imports: 'Keep imports on consecutive lines without blank lines between them.',
      metadata: 'Remove the blank line between module entries.',
    },
  },
  create({ sourceCode, report }) {

    function check(node) {

      const grandparent = node.parent?.parent;

      const context = spacing(
        node,
        node.parent,
        grandparent,
        node.type === 'ArrayExpression' ? grandparent?.parent?.parent : grandparent,
        sourceCode.text,
      );

      if (!context) {
        return;
      }

      const { items, gaps, inModule } = context;

      const singleNewlineMessage = inModule ? 'metadata' : items.length ? 'imports' : 'emptyBlock';

      for (const [index, newlines] of gaps) {
        const previous = items[index - 1] ?? sourceCode.getFirstToken(node);

        const first =
          index < items.length
            ? firstToken(sourceCode, items[index], previous)
            : sourceCode.getLastToken(node);

        const last = sourceCode.getTokenBefore(first, { includeComments: true });

        const distance = first.loc.start.line - last.loc.end.line;

        if (distance === newlines || (inModule && distance === 0)) {
          continue;
        }

        report({
          node: first,
          messageId: newlines === 1 ? singleNewlineMessage : 'blankLine',
          fix(fixer) {

            const line = sourceCode.lines[first.loc.start.line - 1];

            const indent = line.match(/^\s*/)[0];

            const extra =
              distance === 0 &&
              node.type !== 'Program' &&
              node.loc.start.line === first.loc.start.line &&
              index < items.length
                ? '  '
                : '';

            return fixer.replaceTextRange(
              [last.range[1], first.range[0]],
              '\n'.repeat(newlines) + indent + extra,
            );
          },
        });
      }
    }

    return Object.fromEntries([...bodyTypes, ...listTypes].map((type) => [type, check]));
  },
};

/** @type {import('prettier').Printer} */
const printer = {
  ...printers.estree,
  print(path, options, print, args) {

    const { node, parent, grandparent } = path;

    const context = spacing(
      node,
      parent,
      grandparent,
      node.type === 'ArrayExpression' ? path.getParentNode(3) : grandparent,
      options.originalText,
    );

    if (context?.items.length === 0) {
      return ['{', doc.builders.hardline, '}'];
    }

    // Keep the existing spacing in documentation snippets apart from empty bodies.
    if (!context || options.parentParser === 'markdown') {
      return printers.estree.print(path, options, print, args);
    }

    const { items, gaps } = context;

    // Prettier preserves blank lines. Mask extra newlines between entries in the parent's
    // spacing input only, keeping source offsets and the text printed for each child intact.
    let { originalText } = options;

    for (const [index, newlines] of gaps) {
      if (newlines !== 1) {
        continue;
      }

      const start = options.locEnd(items[index - 1]);

      const end = options.locStart(items[index]);

      const gap = originalText.slice(start, end);

      const compact = gap.replace(/\n(?=[ \t]*\n)/g, ' ');

      if (gap !== compact) {
        originalText = originalText.slice(0, start) + compact + originalText.slice(end);
      }
    }

    function printChild(...args) {

      const child = print(...args);

      if (path.siblings !== items) {
        return child;
      }

      // Prettier already preserves a blank line between siblings, but strips edge padding.
      const before =
        gaps.get(path.index) === 2 &&
        (path.isFirst ||
          !util.isNextLineEmpty(options.originalText, options.locEnd(path.previous)));

      const after = path.isLast && gaps.get(items.length) === 2;

      return before || after
        ? [before ? doc.builders.hardline : '', child, after ? doc.builders.hardline : '']
        : child;
    }

    const parentOptions =
      originalText === options.originalText ? options : { ...options, originalText };

    return printers.estree.print(path, parentOptions, printChild, args);
  },
};

module.exports = {
  rules: { 'block-spacing': rule },
  printers: { estree: printer },
};
