;; Loaded by the Steel-enabled Helix fork via HELIX_STEEL_CONFIG.
(require "helix/editor.scm")
(require (prefix-in cmd. "helix/commands.scm"))
(require "helix/misc.scm")
(require (prefix-in hx. "helix/static.scm"))
(require-builtin helix/core/text)
(require-builtin steel/tcp)

(provide pi-send pi-clear pi-follow pi-review pi-accept pi-reject)

(define preview #f)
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

(define (pi-send . args)
  (set! last-snapshot #f)
  (send-current (trim (string-join args " "))))

(define (send-current prompt)
  (define path (hx.cx->current-file))
  (define range (hx.selection->primary-range (hx.current-selection-object)))
  (define start (hx.range->from range))
  (define end (hx.range->to range))
  (cond
    [(or (not path) (equal? path preview))
     (publish-change (hash "cleared" #t))
     (unless (equal? prompt "") (set-status! "Pi: select text in a named source buffer"))]
    [(> (- end start) 65536)
     (publish (hash "cleared" #t))
     (set-status! "Pi: selection too large")]
    [else
     (define rope (editor->text (editor->doc-id (editor-focus))))
     (define line (rope-char->line rope start))
     (define last (max start (- end 1)))
     (define last-line (rope-char->line rope last))
     (define snapshot
       (hash "filePath" path
             "text" (hx.current-highlighted-text!)
             "selection"
             (hash "isEmpty" (= start end)
                   "start" (hash "line" line "character" (- start (rope-line->char rope line)))
                   "end" (hash "line" last-line "character" (- end (rope-line->char rope last-line))))))
     (if (equal? prompt "")
         (publish-change snapshot)
         (set-status! (bridge-request (hash "action" "ask" "prompt" prompt "snapshot" snapshot))))]))

(define (pi-follow)
  (set! following? #t)
  (pi-send)
  (set-status! "Pi: following selections. :pi-clear to stop"))

(define (pi-clear)
  (set! following? #f)
  (publish (hash "cleared" #t))
  (set-status! "Pi: selection sharing off"))

;; Review decisions are tied to the exact preview, never to a queue index.
(define (review-request action path)
  (define dirty
    (map editor-document->path (filter editor-document-dirty? (editor-all-documents))))
  (bridge-request (hash "action" action "preview" path "dirty" dirty)))

(define (bridge-request payload)
  (define stream (tcp-connect address))
  (define out (tcp-stream-writer stream))
  (define in (tcp-stream-buffered-reader stream))
  (tcp-stream-set-read-timeout! stream 1500)
  (display (value->jsexpr-string (hash "token" token "payload" payload)) out)
  (newline out)
  (flush-output-port out)
  (let ([reply (read-line in)])
    (close-output-port out)
    (close-input-port in)
    (trim reply)))

(define (pi-review)
  (open-next "No pending Pi review"))

(define (open-next empty-message)
  (define result (review-request "review" ""))
  (if (starts-with? result "/")
      (begin
        (set! preview result)
        (cmd.vsplit result)
        (set-status! "Pi: :pi-accept or :pi-reject"))
      (set-status! (if (equal? result "No pending Pi review") empty-message result))))

;; The openDiff reply authorizes the write; it does not confirm it.
;; Look up the document again at callback time, without switching focus.
(define (refresh-approved preview-path attempts)
  (enqueue-thread-local-callback-with-delay
    100
    (lambda ()
      (define result (bridge-request (hash "action" "saved" "preview" preview-path)))
      (cond
        [(starts-with? result "/")
         (for-each (lambda (doc)
                     (when (equal? result (editor-document->path doc))
                       (if (editor-document-dirty? doc)
                           (set-status! "Pi: kept unsaved edits; source changed on disk")
                           (editor-document-reload doc))))
                   (editor-all-documents))]
        [(and (equal? result "waiting") (> attempts 1))
         (refresh-approved preview-path (- attempts 1))]
        [else (set-status! "Pi: save not confirmed; buffer unchanged")]))))

(define (decide action)
  (define path (hx.cx->current-file))
  (if (and preview (equal? preview path))
      (let ([result (review-request action path)])
        (if (equal? result "ok")
            (begin
              (set! preview #f)
              (cmd.buffer-close!)
              (when (equal? action "accept") (refresh-approved path 30))
              (open-next (if (equal? action "accept")
                             "Pi review approved"
                             "Pi review rejected")))
            (set-status! result)))
      (set-status! "Focus the :pi-review preview first")))

(define (pi-accept) (decide "accept"))
(define (pi-reject) (decide "reject"))

(register-hook 'document-closed
               (lambda (event)
                 (when (and preview (equal? preview (doc-closed-path event)))
                   (review-request "reject" preview)
                   (set! preview #f))))

(register-hook 'selection-did-change
               (lambda (_view) (when following? (send-current ""))))
