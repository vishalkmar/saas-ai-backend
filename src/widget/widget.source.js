/**
 * The embeddable chat widget (modules 25.01, 25.02, 25.04, 25.05).
 *
 * ## This file runs on somebody else's website
 *
 * That constraint decides everything about it:
 *
 * - **No dependencies, no framework, no build step.** It is served as written.
 *   A customer pastes one script tag; anything that needed bundling would need
 *   a pipeline, a version, and a cache-busting story, and it would be tens of
 *   kilobytes rather than a few.
 * - **Nothing global except one name.** A page may already have jQuery, React,
 *   another vendor's widget and three analytics scripts. Everything here lives
 *   inside one function, and the only thing on `window` is `AgentWidget`.
 * - **A shadow root, not a div.** The host page's CSS would otherwise reach
 *   inside — `* { box-sizing: border-box }`, a `button { }` rule, a reset that
 *   sets `all: unset`. Every one of those is common, and any of them would
 *   break the widget on exactly the sites that are hardest to debug.
 * - **ES5-compatible syntax.** No optional chaining, no `??`, no arrow
 *   functions, no template literals. Not for the browsers themselves — those
 *   are years past — but because a customer's own build step may pass this
 *   file through a minifier or a legacy transpiler, and a syntax error there
 *   takes down their page, not ours.
 *
 * ## What it deliberately does not do
 *
 * It does not read cookies, touch `localStorage` for anything but its own
 * session id, or send anything about the page except the `Origin` the browser
 * attaches. A widget that harvested the host page would be a widget nobody
 * should install.
 */
(function () {
  'use strict';

  if (window.AgentWidget) return;

  var SESSION_KEY = 'agent-widget-session';
  var current = document.currentScript;

  /**
   * Where this script came from.
   *
   * Read from the script tag rather than configured, so a customer pastes one
   * snippet and nothing else — and so a self-hosted or white-labelled
   * deployment works without them editing anything.
   */
  function apiBase() {
    if (!current || !current.src) return '';
    var url = current.src.split('/v1/')[0];
    return url === current.src ? '' : url;
  }

  var BASE = apiBase();
  var KEY = current ? current.getAttribute('data-key') : null;

  function request(path, body) {
    return fetch(BASE + '/v1/widget' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok) {
          var message =
            payload && payload.error && payload.error.message
              ? payload.error.message
              : 'Something went wrong.';
          throw new Error(message);
        }
        return payload.data;
      });
    });
  }

  /**
   * A per-visitor id, so a conversation survives a page change.
   *
   * Wrapped, because `localStorage` throws outright in a private window on some
   * browsers and when a site is embedded in a third-party iframe with cookies
   * blocked. A widget that crashes there is worse than one that forgets.
   */
  function sessionId() {
    var existing = null;

    try {
      existing = window.localStorage.getItem(SESSION_KEY);
    } catch (_error) {
      existing = null;
    }

    if (existing) return existing;

    var id = 'w-' + Math.random().toString(36).slice(2) + Date.now().toString(36);

    try {
      window.localStorage.setItem(SESSION_KEY, id);
    } catch (_error) {
      // In-memory for this page only. Still better than failing.
    }

    return id;
  }

  function css(appearance) {
    return [
      ':host { all: initial; }',
      '*, *::before, *::after { box-sizing: border-box; }',
      '.root {',
      '  position: fixed; bottom: 20px; z-index: 2147483000;',
      appearance.position === 'left' ? '  left: 20px;' : '  right: 20px;',
      '  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;',
      '  color: #111827;',
      '}',
      '.launcher {',
      '  display: flex; align-items: center; gap: 8px;',
      '  border: 0; border-radius: 999px; cursor: pointer;',
      '  padding: 12px 18px; font-size: 15px; font-weight: 500;',
      '  color: #fff; background: ' + appearance.primaryColor + ';',
      '  box-shadow: 0 6px 20px rgba(0,0,0,.18);',
      '}',
      '.launcher:focus-visible { outline: 3px solid #fff; outline-offset: 2px; }',
      '.panel {',
      '  display: flex; flex-direction: column;',
      '  width: 370px; max-width: calc(100vw - 40px);',
      '  height: 520px; max-height: calc(100vh - 120px);',
      '  background: #fff; border-radius: 14px; overflow: hidden;',
      '  box-shadow: 0 12px 44px rgba(0,0,0,.22);',
      '}',
      '.head { padding: 14px 16px; color: #fff; background: ' + appearance.primaryColor + '; }',
      '.head h2 { margin: 0; font-size: 15px; font-weight: 600; }',
      '.head p { margin: 2px 0 0; font-size: 13px; opacity: .85; }',
      '.close {',
      '  position: absolute; top: 10px; border: 0; background: transparent;',
      '  color: #fff; font-size: 20px; line-height: 1; cursor: pointer; padding: 4px 8px;',
      appearance.position === 'left' ? '  right: 10px;' : '  right: 10px;',
      '}',
      '.log { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 10px; }',
      '.msg { max-width: 85%; padding: 9px 12px; border-radius: 14px; white-space: pre-wrap; word-break: break-word; }',
      '.msg.them { align-self: flex-start; background: #f3f4f6; border-bottom-left-radius: 4px; }',
      '.msg.me { align-self: flex-end; color: #fff; border-bottom-right-radius: 4px; background: ' + appearance.primaryColor + '; }',
      '.msg.err { align-self: flex-start; background: #fef2f2; color: #991b1b; }',
      '.sources { align-self: flex-start; font-size: 12px; color: #6b7280; }',
      '.form { display: flex; gap: 8px; padding: 12px; border-top: 1px solid #e5e7eb; }',
      '.form input {',
      '  flex: 1; min-width: 0; padding: 9px 12px; font: inherit;',
      '  border: 1px solid #d1d5db; border-radius: 8px;',
      '}',
      '.form input:focus { outline: 2px solid ' + appearance.primaryColor + '; border-color: transparent; }',
      '.form button {',
      '  border: 0; border-radius: 8px; padding: 9px 14px; cursor: pointer;',
      '  color: #fff; font: inherit; background: ' + appearance.primaryColor + ';',
      '}',
      '.form button[disabled] { opacity: .5; cursor: default; }',
      '.brand { padding: 0 12px 10px; font-size: 11px; color: #9ca3af; text-align: center; }',
      '.dots { display: inline-block; }',
      '.dots span { animation: blink 1.2s infinite; }',
      '.dots span:nth-child(2) { animation-delay: .2s; }',
      '.dots span:nth-child(3) { animation-delay: .4s; }',
      '@keyframes blink { 0%, 60%, 100% { opacity: .25 } 30% { opacity: 1 } }',
      /*
       * A visitor who has asked their browser to reduce motion has usually done
       * so for a reason that matters more than a typing indicator.
       */
      '@media (prefers-reduced-motion: reduce) { .dots span { animation: none; opacity: .6 } }',
    ].join('\n');
  }

  function Widget(config) {
    var appearance = config.appearance;
    var agentName = config.agentName;

    var host = document.createElement('div');
    host.setAttribute('data-agent-widget', '');
    // The shadow root is what keeps the host page's CSS out.
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

    var style = document.createElement('style');
    style.textContent = css(appearance);
    root.appendChild(style);

    var container = document.createElement('div');
    container.className = 'root';
    root.appendChild(container);

    var open = false;
    var busy = false;
    var session = sessionId();
    var log;
    var input;
    var send;
    var launcher;

    function el(tag, className, text) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function scrollDown() {
      if (log) log.scrollTop = log.scrollHeight;
    }

    function say(who, text) {
      var node = el('div', 'msg ' + who, text);
      log.appendChild(node);
      scrollDown();
      return node;
    }

    function thinking() {
      var node = el('div', 'msg them');
      var dots = el('span', 'dots');
      dots.appendChild(el('span', null, '•'));
      dots.appendChild(el('span', null, '•'));
      dots.appendChild(el('span', null, '•'));
      node.setAttribute('aria-label', 'Thinking');
      node.appendChild(dots);
      log.appendChild(node);
      scrollDown();
      return node;
    }

    function ask(question) {
      if (busy || !question) return;
      busy = true;
      send.disabled = true;

      say('me', question);
      input.value = '';
      var pending = thinking();

      request('/chat', { key: KEY, question: question, sessionId: session })
        .then(function (data) {
          pending.remove();
          say('them', data.answer);

          if (data.citations && data.citations.length > 0) {
            var labels = data.citations
              .map(function (citation) {
                return citation.label;
              })
              .join(', ');
            log.appendChild(el('div', 'sources', 'Source: ' + labels));
            scrollDown();
          }
        })
        .catch(function (error) {
          pending.remove();
          /*
           * The server's own words. "This key is not authorised for this
           * website" is the message a customer needs when they have pasted the
           * snippet onto a domain they never registered, and inventing a
           * friendlier one would hide the only clue.
           */
          say('err', error.message);
        })
        .then(function () {
          busy = false;
          send.disabled = false;
          input.focus();
        });
    }

    function buildPanel() {
      var panel = el('div', 'panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', appearance.title || agentName);

      var head = el('div', 'head');
      head.style.position = 'relative';
      head.appendChild(el('h2', null, appearance.title));
      if (appearance.subtitle) head.appendChild(el('p', null, appearance.subtitle));

      var close = el('button', 'close', '×');
      close.setAttribute('aria-label', 'Close chat');
      close.addEventListener('click', function () {
        toggle(false);
      });
      head.appendChild(close);
      panel.appendChild(head);

      log = el('div', 'log');
      // Announced to a screen reader as replies arrive, without stealing focus.
      log.setAttribute('role', 'log');
      log.setAttribute('aria-live', 'polite');
      panel.appendChild(log);

      var form = el('form', 'form');
      input = el('input');
      input.type = 'text';
      input.placeholder = appearance.placeholder;
      input.setAttribute('aria-label', appearance.placeholder);
      input.maxLength = 2000;

      send = el('button', null, 'Send');
      send.type = 'submit';

      form.appendChild(input);
      form.appendChild(send);
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        ask(input.value.trim());
      });
      panel.appendChild(form);

      if (appearance.showBranding) {
        panel.appendChild(el('div', 'brand', 'Powered by AI'));
      }

      return panel;
    }

    function toggle(next) {
      open = next === undefined ? !open : next;
      container.textContent = '';

      if (open) {
        var panel = buildPanel();
        container.appendChild(panel);
        if (appearance.greeting) say('them', appearance.greeting);
        input.focus();
      } else {
        container.appendChild(launcher);
        launcher.focus();
      }
    }

    launcher = el('button', 'launcher', appearance.launcherLabel || 'Chat');
    launcher.setAttribute('aria-label', 'Open chat');
    launcher.addEventListener('click', function () {
      toggle(true);
    });

    container.appendChild(launcher);

    // Escape closes it, which is what every dialog on the web does.
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && open) toggle(false);
    });

    document.body.appendChild(host);

    return {
      open: function () {
        toggle(true);
      },
      close: function () {
        toggle(false);
      },
      ask: ask,
      destroy: function () {
        host.remove();
      },
    };
  }

  var instance = null;

  function boot() {
    if (!KEY) return;

    request('/config?key=' + encodeURIComponent(KEY))
      .then(function (config) {
        instance = Widget(config);
        window.AgentWidget.open = instance.open;
        window.AgentWidget.close = instance.close;
        window.AgentWidget.ask = instance.ask;
        window.AgentWidget.destroy = instance.destroy;
      })
      .catch(function (error) {
        /*
         * Console only, and nothing on the page.
         *
         * A misconfigured widget must not put an error box on somebody's
         * website in front of their customers. The person who needs this
         * message is the developer who pasted the snippet, and they are the one
         * looking at the console.
         */
        if (window.console && window.console.warn) {
          window.console.warn('[agent-widget] ' + error.message);
        }
      });
  }

  window.AgentWidget = { boot: boot };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
