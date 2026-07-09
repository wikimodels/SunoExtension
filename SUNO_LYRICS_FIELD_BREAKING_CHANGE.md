# 🚨 Breaking Change: suno.com — поле Lyrics переехало на Lexical Editor

## Краткое описание

Сайт **suno.com** обновил интерфейс страницы создания песен (`/create`).
Поле ввода текста песни (Lyrics) **перестало быть `<textarea>`** и теперь является
**rich-text редактором на базе [Lexical](https://lexical.dev/)** (open-source редактор от Meta).

Любой код (расширение, скрипт, автоматизация), который ранее работал с полем лирики
через `textarea.value` или `input` events — **сломан**.

---

## Что было раньше (старый DOM)

```html
&lt;!-- Старая версия suno.com — обычная textarea --&gt;
&lt;textarea
  data-testid="lyrics-textarea"
  placeholder="Enter your own lyrics..."
&gt;
  [Verse 1]
  Some lyrics here...
&lt;/textarea&gt;
```

**Как работала запись:**
```js
// Через нативный React-сеттер + dispatch input event
const proto = Object.getPrototypeOf(textarea);
const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
descriptor.set.call(textarea, newText);
textarea.dispatchEvent(new Event('input', { bubbles: true }));
```

**Как работало чтение:**
```js
const text = textarea.value;
```

---

## Что стало сейчас (новый DOM)

```html
&lt;!-- Новая версия suno.com — Lexical Editor (contenteditable div) --&gt;
&lt;div
  aria-label="Lyrics editor"
  class="lyrics-editor-content touch-pan-y"
  contenteditable="true"
  role="textbox"
  spellcheck="true"
  data-lexical-editor="true"
  style="user-select: text; white-space: pre-wrap; word-break: break-word;"
&gt;
  &lt;p class="lyrics-paragraph" dir="ltr"&gt;
    &lt;span data-lexical-text="true"&gt;[Verse 1]&lt;/span&gt;
  &lt;/p&gt;
  &lt;p class="lyrics-paragraph" dir="ltr"&gt;
    &lt;span data-lexical-text="true"&gt;Some lyrics here...&lt;/span&gt;
  &lt;/p&gt;
&lt;/div&gt;
```

Вокруг редактора появились кнопки управления (Undo, Redo, New draft, Saved lyrics):
```html
&lt;button aria-label="Undo" ...&gt;&lt;/button&gt;
&lt;button aria-label="Redo" ...&gt;&lt;/button&gt;
&lt;button aria-label="New draft" ...&gt;&lt;/button&gt;
&lt;button aria-label="Saved lyrics" ...&gt;&lt;/button&gt;
&lt;button aria-label="Open full screen lyrics editor" ...&gt;&lt;/button&gt;
```

**Надёжные CSS-селекторы для поиска нового поля:**
```js
// Самый надёжный — атрибут data-lexical-editor уникален на странице
document.querySelector('div[data-lexical-editor="true"]')

// Альтернатива — по классу
document.querySelector('.lyrics-editor-content[contenteditable="true"]')

// Альтернатива — по aria-label
document.querySelector('div[aria-label="Lyrics editor"]')
```

---

## Почему старый код не работает

### Проблема 1: Поиск элемента

```js
// ❌ Возвращает null — такого элемента больше нет
document.querySelector('textarea[data-testid="lyrics-textarea"]')
document.querySelector('textarea[placeholder*="lyrics"]')
```

### Проблема 2: Запись значения

У `contenteditable div` **нет свойства `.value`**.

```js
// ❌ value всегда undefined
element.value = "new text";

// ❌ React Native Setter рассчитан только на input/textarea
const descriptor = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(element), 'value'
);
descriptor.set.call(element, "new text"); // TypeError или игнорируется
```

Lexical хранит состояние в своём внутреннем **EditorState** — напрямую менять DOM
бессмысленно, Lexical его перезапишет при следующем рендере.

### Проблема 3: Чтение значения

```js
const text = element.value; // ❌ всегда пустая строка ""
const text = element.innerText; // ✅ работает
const text = element.textContent; // ✅ работает (без форматирования)
```

---

## Решение — как правильно записать текст в Lexical Editor

Lexical прослушивает нативные браузерные события редактирования.
Самый надёжный способ — `document.execCommand`:

```js
/**
 * Вставляет текст в Lexical Editor (contenteditable div).
 *
 * Почему работает: execCommand('insertText') генерирует нативное
 * 'beforeinput' событие с inputType="insertText". Lexical регистрирует
 * обработчик именно на 'beforeinput' и обновляет свой EditorState.
 * DOM обновляется реактивно — точно так же, как при ручном вводе.
 *
 * @param {HTMLElement} element - div[data-lexical-editor="true"]
 * @param {string} value        - текст (\n как разделитель строк)
 */
function setLexicalValue(element, value) {
  element.focus();
  document.execCommand('selectAll', false, null);
  document.execCommand('insertText', false, value);
}
```

---

## Готовые универсальные функции (copy-paste)

```js
/**
 * Найти поле лирики — поддерживает и новый Lexical, и старый textarea.
 */
function findLyricsField() {
  // Приоритет 1: Новый Lexical Editor (Suno, середина 2025+)
  const lexical = document.querySelector('div[data-lexical-editor="true"]');
  if (lexical) return lexical;

  // Fallback: старый textarea по data-testid
  const byTestId = document.querySelector('textarea[data-testid="lyrics-textarea"]');
  if (byTestId) return byTestId;

  // Самый общий fallback: textarea по placeholder
  return Array.from(document.querySelectorAll('textarea')).find((el) =>
    /lyrics|instrumental/i.test(el.placeholder)
  ) || null;
}

/**
 * Записать текст — сама определяет тип редактора.
 */
function setLyricsValue(element, value) {
  if (element.contentEditable === 'true') {
    // Новый Lexical Editor
    element.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('insertText', false, value);
  } else {
    // Старый React textarea — нативный сеттер
    const proto = Object.getPrototypeOf(element);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

/**
 * Прочитать текст — сама определяет тип редактора.
 */
function getLyricsValue(element) {
  if (!element) return '';
  if (element.contentEditable === 'true') {
    return element.innerText.trim();
  }
  return element.value.trim();
}
```

---

## Остальные поля страницы — не изменились

| Поле | Тип элемента | Рабочий селектор |
|---|---|---|
| **Lyrics** ⚠️ | `div[contenteditable]` + Lexical | `div[data-lexical-editor="true"]` |
| **Style of Music** | `<textarea maxlength="1000">` | `textarea[maxlength="1000"]` |
| **Song Title** | `<input>` | `input` с `placeholder` содержащим "Song Title" |
| **Create button** | `<button>` | `button[aria-label="Create song"]` |

---

## ⚠️ Ловушка: CoWriter textarea

В новом DOM рядом с редактором есть `<textarea data-cowrite-input="true">` —
это поле ввода промпта для AI-помощника. **Не перепутать** с полем лирики!

```js
// ❌ НЕ то — это prompt для CoWriter AI
document.querySelector('textarea[data-cowrite-input="true"]')

// ✅ То самое поле лирики
document.querySelector('div[data-lexical-editor="true"]')
```

---

## Когда обнаружена проблема

- **Дата:** июль 2025
- **Страница:** `suno.com/create`, Custom Mode включён

---

*Документ составлен для переноса фикса в другие расширения/скрипты, работающие с suno.com.*
