export interface MysqlCreatedObject {
  kind: 'table' | 'index' | 'trigger';
  name: string;
  tableName?: string;
}

const isWord = (character: string | undefined) =>
  character !== undefined && /[A-Za-z0-9_$]/.test(character);

/**
 * Split a MySQL migration into statements without treating semicolons inside
 * literals, comments, or compound CREATE TRIGGER bodies as statement ends.
 * DELIMITER directives are client-side instructions and are not sent to mysql2.
 */
export function splitMysqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let statement = '';
  let delimiter = ';';
  let quote: "'" | '"' | '`' | undefined;
  let lineComment = false;
  let blockComment = false;
  let lineStart = true;
  let hasSql = false;
  let trigger = false;
  let triggerBodyDepth = 0;
  let pendingEnd = false;
  let words: string[] = [];
  let word = '';

  const finishWord = () => {
    if (!word) return;
    const token = word.toUpperCase();
    if (pendingEnd) {
      if (!['IF', 'CASE', 'LOOP', 'WHILE', 'REPEAT'].includes(token))
        triggerBodyDepth = Math.max(0, triggerBodyDepth - 1);
      pendingEnd = false;
    }
    words.push(token);
    if (words[0] === 'CREATE' && words.includes('TRIGGER')) trigger = true;
    if (trigger && token === 'BEGIN') triggerBodyDepth += 1;
    if (trigger && token === 'END') pendingEnd = true;
    word = '';
  };

  const resetStatement = () => {
    statement = '';
    hasSql = false;
    trigger = false;
    triggerBodyDepth = 0;
    pendingEnd = false;
    words = [];
    word = '';
  };

  for (let index = 0; index < sql.length;) {
    if (lineStart && !quote && !lineComment && !blockComment) {
      const lineEnd = sql.indexOf('\n', index);
      const end = lineEnd === -1 ? sql.length : lineEnd;
      const line = sql.slice(index, end);
      const directive = /^\s*DELIMITER\s+(\S+)\s*(?:\r)?$/i.exec(line);
      if (directive) {
        finishWord();
        if (hasSql) throw new Error('DELIMITER directive must be between MySQL statements');
        delimiter = directive[1]!;
        index = lineEnd === -1 ? end : end + 1;
        lineStart = true;
        statement += '\n';
        continue;
      }
    }

    const character = sql[index]!;
    const next = sql[index + 1];

    if (lineComment) {
      statement += character;
      index += 1;
      if (character === '\n') {
        lineComment = false;
        lineStart = true;
      } else lineStart = false;
      continue;
    }
    if (blockComment) {
      statement += character;
      if (character === '*' && next === '/') {
        statement += '/';
        index += 2;
        blockComment = false;
      } else index += 1;
      lineStart = character === '\n';
      continue;
    }
    if (quote) {
      statement += character;
      if (character === '\\' && quote !== '`' && next !== undefined) {
        statement += next;
        index += 2;
        lineStart = next === '\n';
        continue;
      }
      if (character === quote) {
        if (next === quote) {
          statement += next;
          index += 2;
          lineStart = false;
          continue;
        }
        quote = undefined;
      }
      index += 1;
      lineStart = character === '\n';
      continue;
    }

    if (character === '-' && next === '-' && (sql[index + 2] ?? ' ').charCodeAt(0) <= 32) {
      finishWord();
      statement += '--';
      index += 2;
      lineComment = true;
      lineStart = false;
      continue;
    }
    if (character === '#') {
      finishWord();
      statement += character;
      index += 1;
      lineComment = true;
      lineStart = false;
      continue;
    }
    if (character === '/' && next === '*') {
      finishWord();
      if (sql[index + 2] === '!') hasSql = true;
      statement += '/*';
      index += 2;
      blockComment = true;
      lineStart = false;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      finishWord();
      quote = character;
      statement += character;
      hasSql = true;
      index += 1;
      lineStart = false;
      continue;
    }

    // Check delimiters before tokenizing: '$' is legal in MySQL identifiers,
    // but is also commonly used in a custom delimiter such as $$.
    if (sql.startsWith(delimiter, index)) {
      finishWord();
      if (pendingEnd) {
        triggerBodyDepth = Math.max(0, triggerBodyDepth - 1);
        pendingEnd = false;
      }
      if (triggerBodyDepth === 0) {
        const complete = statement.trim();
        if (hasSql && complete) statements.push(complete);
        resetStatement();
        index += delimiter.length;
        lineStart = false;
        continue;
      }
    }

    if (isWord(character)) word += character;
    else finishWord();

    statement += character;
    if (!/\s/.test(character)) hasSql = true;
    index += 1;
    lineStart = character === '\n';
  }

  finishWord();
  if (quote) throw new Error('Unterminated quoted value in MySQL migration');
  if (blockComment) throw new Error('Unterminated block comment in MySQL migration');
  if (trigger && triggerBodyDepth > 0)
    throw new Error('Unterminated CREATE TRIGGER body in MySQL migration');
  if (hasSql && statement.trim()) statements.push(statement.trim());
  return statements;
}

export function stripLeadingComments(input: string): string {
  let sql = input.trimStart();
  while (true) {
    const block = /^\/\*[\s\S]*?\*\/\s*/.exec(sql);
    if (block) {
      sql = sql.slice(block[0].length);
      continue;
    }
    const line = /^(?:--[^\r\n]*|#[^\r\n]*)(?:\r?\n|$)\s*/.exec(sql);
    if (line) {
      sql = sql.slice(line[0].length);
      continue;
    }
    return sql;
  }
}

/** Extract names used by the safe partial-migration preflight. */
export function mysqlCreatedObject(statement: string): MysqlCreatedObject | null {
  const sql = stripLeadingComments(statement);
  const table =
    /^CREATE\s+(?:TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`[^`]+`\.)?`?([\w$]+)`?/i.exec(
      sql,
    );
  if (table) return { kind: 'table', name: table[1]! };

  const index =
    /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([\w$]+)`?\s+ON\s+`?([\w$]+)`?/i.exec(
      sql,
    );
  if (index) return { kind: 'index', name: index[1]!, tableName: index[2]! };

  const trigger =
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*[^\s]+\s+)?TRIGGER\s+`?([\w$]+)`?/i.exec(sql);
  if (trigger) return { kind: 'trigger', name: trigger[1]! };
  return null;
}
