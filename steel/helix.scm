;; Loaded by the Steel-enabled Helix fork via HELIX_STEEL_CONFIG.
(require "helix/editor.scm")
(require (prefix-in cmd. "helix/commands.scm"))
(require "helix/misc.scm")
(require (prefix-in hx. "helix/static.scm"))
(require-builtin helix/core/text)
(require-builtin steel/tcp)

(require "editor-rpc.scm")
(provide pi-send pi-clear pi-follow pi-review pi-accept pi-reject pi-diff pi-status pi-next-hunk pi-prev-hunk)
(define comparison #f)

(define preview #f)
(define review-view #f)
(define source-view #f)
(define following? #f)
(define last-snapshot #f)
;; A one-shot selection expires when the range changes. Never send the new
;; selection automatically unless the user enabled :pi-follow.
(define sent-range #f)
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

(define (source-path)
  (define path (hx.cx->current-file))
  (and path (not (equal? path preview)) (not (equal? path comparison)) path))

(define (file-only path)
  (define point (hash "line" (hx.get-current-line-number)
                      "character" (hx.get-current-column-number)))
  (hash "filePath" path "text" ""
        "modified" (editor-document-dirty? (editor->doc-id (editor-focus)))
        "selection" (hash "isEmpty" #t "start" point "end" point)))

(define (range-key)
  (define range (hx.selection->primary-range (hx.current-selection-object)))
  (list (source-path) (hx.range->from range) (hx.range->to range)))

(define (send-current prompt)
  (define path (source-path))
  (define range (hx.selection->primary-range (hx.current-selection-object)))
  (define start (hx.range->from range))
  (define end (hx.range->to range))
  (set! sent-range #f)
  (cond
    [(not path)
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
     ;; Helix normally represents a bare cursor as a one-character range.
     (define cursor? (or (<= (- end start) 1)
                         (equal? (hx.current-highlighted-text!) "\r\n")
                         (equal? (hx.current-highlighted-text!) (hx.current-selection->string))))
     (define snapshot
       (if cursor? (file-only path)
           (hash "filePath" path "text" (hx.current-highlighted-text!)
                 "modified" (editor-document-dirty? (editor->doc-id (editor-focus)))
                 "selection"
                 (hash "isEmpty" #f
                       "start" (hash "line" line "character" (- start (rope-line->char rope line)))
                       "end" (hash "line" last-line "character" (- end (rope-line->char rope last-line)))))))
     (unless (or following? cursor?) (set! sent-range (range-key)))
     (if (equal? prompt "")
         (publish-change snapshot)
         (begin
           (set! last-snapshot snapshot)
           (set-status! (bridge-request (hash "action" "ask" "prompt" prompt "snapshot" snapshot)))))]))

(define (pi-follow)
  (bridge-request (hash "action" "follow" "enabled" #t))
  (set! following? #t)
  (pi-send)
  (set-status! "Pi: following selections. :pi-clear to stop"))

(define (pi-clear)
  (bridge-request (hash "action" "follow" "enabled" #f))
  (set! following? #f)
  (set! sent-range #f)
  (let ([path (source-path)])
    (publish (if path (file-only path) (hash "cleared" #t))))
  (set-status! "Pi: selection sharing off"))

;; Review decisions are tied to the exact preview, never to a queue index.
(define (review-request action path)
  (define dirty
    (map editor-document->path (filter editor-document-dirty? (editor-all-documents))))
  (if (or (equal? action "accept") (equal? action "diff") (equal? action "summary"))
      (bridge-request (hash "action" action "preview" path "dirty" dirty
                            "text" (document-text (find-document path))))
      (bridge-request (hash "action" action "preview" path "dirty" dirty))))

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

;; Never dereference a remembered ViewId: the user may have closed the split.
(define (visible-view path)
  (define doc (and path (find-document path)))
  (and doc (editor-doc-in-view? doc)))

(define (show-review path)
  (define view (visible-view path))
  (cond
    [view (editor-set-focus! view)]
    [(and review-view (equal? review-view (editor-focus))) (cmd.open path)]
    [else
     (set! source-view (editor-focus))
     (cmd.vsplit path)
     (when (equal? path (hx.cx->current-file)) (set! review-view (editor-focus)))]))

(define (pi-review)
  (cond
    [(visible-view comparison)
     (editor-set-focus! (visible-view comparison))
     (pi-diff)]
    [(and preview (find-document preview) (path-exists? preview)) (show-review preview)]
    [else (open-next "No pending Pi review")]))

;; Compare the live draft on demand. Never parse a patch as editable source.
(define (pi-diff)
  (cond
    [(and comparison (equal? comparison (hx.cx->current-file)))
     (cmd.buffer-close!)
     (set! comparison #f)
     (when preview (show-review preview))]
    [(and preview (equal? preview (hx.cx->current-file)))
     (define path (review-request "diff" preview))
     (if (starts-with? path "/")
         (begin
           (set! comparison path)
           (cmd.open path)
           (editor-document-reload (find-document path))
           (set-status! "Pi: comparison only. :pi-diff returns to the editable draft"))
         (set-status! path))]
    [else (set-status! "Focus the Pi draft first")]))

;; Select the changed lines backwards so Helix keeps the cursor at the
;; first line. Deletions have no draft text: leave a cursor at the gap.
(define (visit-hunk backwards first?)
  (define path (hx.cx->current-file))
  (define diff? (and comparison (equal? path comparison)))
  (cond
    [(and preview (or diff? (equal? path preview)))
     (define doc (editor->doc-id (editor-focus)))
     (define reply (bridge-request
       (hash "action" "hunk" "preview" preview "comparison" diff?
             "row" (if first? -1 (hx.get-current-line-number)) "backwards" backwards
             "text" (document-text doc))))
     (if (starts-with? reply "{")
         (let* ([stop (string->jsexpr reply)]
                [row (hash-get stop 'start)]
                [count (hash-get stop 'count)]
                [rope (editor->text doc)]
                [start (rope-line->char rope row)]
                [end (rope-line->char rope (+ row count))])
           (cmd.goto-line (+ row 1))
           (when (> end start)
             (hx.set-current-selection-object! (hx.range->selection (hx.range end start))))
           (set-status! (hash-get stop 'note)))
         (set-status! reply))]
    [else (set-status! "Focus the Pi draft or comparison first")]))

(define (pi-next-hunk) (visit-hunk #f #f))
(define (pi-prev-hunk) (visit-hunk #t #f))

(define (pi-status)
  (define doc (editor->doc-id (editor-focus)))
  (define counts (editor-document-diagnostic-counts doc))
  (if (and preview (equal? preview (hx.cx->current-file)))
      (set-status! (review-request "summary" preview))
      (set-status! (string-append "Pi | diagnostics [hint,info,warn,error] "
                                  (value->jsexpr-string counts)
                                  (if preview " | review active" "")))))

;; Capture unsaved edits and validate the revision on the editor thread.
(define (check-draft)
  (when (and preview (path-exists? (string-append preview ".pi-request")))
    (define doc (find-document preview))
    (when doc
      (define result (bridge-request (hash "action" "draft" "preview" preview
                                           "text" (document-text doc))))
      (when (equal? result "reload")
        (editor-document-reload doc)
        (bridge-request (hash "action" "applied" "preview" preview
                              "text" (document-text doc)))
        (set-status! "Pi updated the editable draft")))))

(define (open-next empty-message)
  (show-next (review-request "review" "") empty-message))

(define (show-next result empty-message)
  (if (starts-with? result "/")
      (begin
        (set! preview result)
        (let ([target (review-request "target" preview)])
          (unless (visible-view result)
            (when (and (starts-with? target "/") (path-exists? target)
                       (not (equal? target (hx.cx->current-file))))
              (cmd.open target)))
          (show-review result)
          (when (equal? result (hx.cx->current-file)) (visit-hunk #f #t))))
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

;; :buffer-close! alone can restore an older buffer inside the review split.
;; Close the owned view first, but only if another view is demonstrably live.
(define (finish-review path)
  (define views (filter (lambda (v) (and v (not (equal? v (editor-focus)))))
                        (map editor-doc-in-view? (editor-all-documents))))
  (define original (filter (lambda (v) (equal? v source-view)) views))
  (set! preview #f)
  (when (and review-view (equal? review-view (editor-focus)) (not (null? views)))
    (cmd.quit)
    (unless (null? original) (editor-set-focus! (car original))))
  (set! review-view #f)
  (set! source-view #f)
  (when (and comparison (find-document comparison)) (cmd.buffer-close! comparison))
  (set! comparison #f)
  (when (find-document path) (cmd.buffer-close! path)))

(define (decide action)
  (define path (hx.cx->current-file))
  (if (and preview (equal? preview path))
      (let* ([target (review-request "target" path)]
             [result (review-request action path)])
        (if (equal? result "ok")
            (let ([next (review-request "review" "")])
              (when (equal? action "accept") (refresh-approved path 30))
              ;; Keep the source view untouched for successive drafts of the
              ;; same file. Replace only the owned split, then retire its old buffer.
              (if (and (starts-with? next "/") (equal? target (review-request "target" next))
                       (equal? review-view (editor-focus)) (visible-view target)
                       (not comparison) (not (visible-view next)))
                  (begin
                    (set! preview next)
                    (cmd.open next)
                    (cmd.buffer-close! path)
                    (when (equal? next (hx.cx->current-file)) (visit-hunk #f #t)))
                  (begin
                    (finish-review path)
                    (show-next next (if (equal? action "accept")
                                        "Pi review approved"
                                        "Pi review rejected")))))
            (set-status! result)))
      (set-status! "Focus the :pi-review preview first")))

(define (pi-accept) (decide "accept"))
(define (pi-reject) (decide "reject"))

(register-hook 'document-closed
               (lambda (event)
                 (when (and preview (equal? preview (doc-closed-path event)))
                   (review-request "reject" preview)
                   (set! preview #f)
                   (set! review-view #f)
                   (set! source-view #f))))

(define (selection-changed _view)
  (cond
    [following? (send-current "")]
    [(and sent-range (not (equal? sent-range (range-key))))
     (define path (source-path))
     (define same-file? (and path (equal? path (car sent-range))))
     (set! sent-range #f)
     (publish-change (if same-file? (file-only path) (hash "cleared" #t)))]))

(register-hook 'selection-did-change selection-changed)

;; Older running bridges may hot-reload this module before being restarted.
(when (not (Err? (maybe-get-env-var "PI_HELIX_RPC_SIGNAL")))
  (start-editor-rpc bridge-request check-draft)
  ;; View IDs cannot cross a Steel engine reset. Recover only live documents,
  ;; never reopen a path or replace an unsaved buffer during initialization.
  (enqueue-thread-local-callback-with-delay 1
    (lambda ()
      (define reply (bridge-request (hash "action" "restore")))
      (when (starts-with? reply "{")
        (define state (string->jsexpr reply))
        (define draft (hash-get state 'preview))
        (define diff (hash-get state 'comparison))
        (set! following? (hash-get state 'following))
        (when (and draft (find-document draft))
          (set! preview draft)
          (when (and diff (find-document diff)) (set! comparison diff))
          (set! review-view (or (visible-view preview) (visible-view comparison)))
          (set! source-view (visible-view (hash-get state 'source))))))))
