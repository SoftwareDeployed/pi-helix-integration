;; Loaded by the Steel-enabled Helix fork via HELIX_STEEL_CONFIG.
(require "helix/editor.scm")
(require "helix/misc.scm")
(require (prefix-in hx. "helix/static.scm"))
(require-builtin helix/core/text)
(require-builtin steel/tcp)

(provide pi-send pi-clear pi-follow)

(define following? #f)
(define last-snapshot #f)
(define address (env-var "PI_HELIX_ADDRESS"))
(define token (env-var "PI_HELIX_TOKEN"))

;; One newline-delimited JSON frame per connection. Selection text is JSON
;; data, never Scheme source, a shell command, or a command-line argument.
(define (publish payload)
  (set! last-snapshot payload)
  (let* ([frame (value->jsexpr-string (hash "token" token "payload" payload))]
         [port (tcp-stream-writer (tcp-connect address))])
    (display frame port)
    (newline port)
    (flush-output-port port)
    (close-output-port port)))

;; Selection hooks can be dispatched after :pi-follow already sent the
;; current range. Suppress duplicates only for automatic updates.
(define (publish-change payload)
  (unless (equal? payload last-snapshot) (publish payload)))

(define (pi-send)
  (set! last-snapshot #f)
  (send-current))

(define (send-current)
  (define path (hx.cx->current-file))
  (define range (hx.selection->primary-range (hx.current-selection-object)))
  (define start (hx.range->from range))
  (define end (hx.range->to range))
  (cond
    [(not path) (publish-change (hash "cleared" #t))]
    [(> (- end start) 65536)
     (publish (hash "cleared" #t))
     (set-status! "Pi: selection too large")]
    [else
     (define rope (editor->text (editor->doc-id (editor-focus))))
     (define line (rope-char->line rope start))
     (define last (max start (- end 1)))
     (define last-line (rope-char->line rope last))
     (publish-change
       (hash "filePath" path
             "text" (hx.current-highlighted-text!)
             "selection"
             (hash "isEmpty" (= start end)
                   "start" (hash "line" line "character" (- start (rope-line->char rope line)))
                   "end" (hash "line" last-line "character" (- end (rope-line->char rope last-line))))))]))

(define (pi-follow)
  (set! following? #t)
  (pi-send)
  (set-status! "Pi: following selections. :pi-clear to stop"))

(define (pi-clear)
  (set! following? #f)
  (publish (hash "cleared" #t))
  (set-status! "Pi: selection sharing off"))

(register-hook 'selection-did-change
               (lambda (_view) (when following? (send-current))))
