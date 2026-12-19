(require "helix/editor.scm")
(require "helix/misc.scm")
(require (prefix-in cmd. "helix/commands.scm"))
(require (prefix-in hx. "helix/static.scm"))
(require-builtin helix/core/text)
(provide start-editor-rpc find-document document-text)

(define (find-document path)
  (define docs (filter (lambda (d) (equal? path (editor-document->path d))) (editor-all-documents)))
  (if (null? docs) #f (car docs)))

(define (document-text doc)
  (define rope (editor->text doc))
  (when (> (rope-len-chars rope) 524288) (error "Buffer too large"))
  (rope->string rope))

(define (document-info doc)
  (define path (editor-document->path doc))
  (hash "path" path "active" (equal? path (hx.cx->current-file))
        "visible" (if (editor-doc-in-view? doc) #t #f)
        "dirty" (editor-document-dirty? doc) "language" (editor-document->language doc)
        "summary" (editor-document-diagnostic-counts doc) "counts" '()))

(define (server-info client)
  (hash "name" (lsp-client-name client) "ready" (lsp-client-initialized? client)
        "encoding" (lsp-client-offset-encoding client)))

(define (reveal request)
  (define file (hash-get request 'path))
  (define line (hash-get request 'line))
  (unless (equal? file (hx.cx->current-file)) (cmd.open file))
  (unless (equal? file (hx.cx->current-file)) (error "Unable to open file"))
  (let* ([rope (editor->text (editor->doc-id (editor-focus)))]
         [row (- line 1)]
         [byte (+ (rope-line->byte rope row) (- (hash-get request 'column) 1))]
         [size (rope-char->byte rope (rope-len-chars rope))])
    (when (> byte size) (error "Invalid column"))
    (let ([pos (rope-byte->char rope byte)])
      (unless (and (= byte (rope-char->byte rope pos)) (= row (rope-char->line rope pos)))
        (error "Invalid position"))
      (cmd.goto-line line)
      (cmd.goto-column (- pos (rope-line->char rope row))))))

(define (dispatch request exchange)
  (define id (hash-get request 'id))
  (define op (hash-get request 'op))
  (define (reply data) (exchange (hash "action" "reply" "id" id "data" data)))
  (define (fail message) (exchange (hash "action" "reply" "id" id "error" message)))
  (with-handler (lambda (_) (fail "Helix could not execute the request"))
    (cond
      [(equal? op "documents") (reply (map document-info (editor-all-documents)))]
      [(equal? op "buffer")
       (define doc (find-document (hash-get request 'path)))
       (if doc (reply (hash "text" (document-text doc) "modified" (editor-document-dirty? doc)))
           (fail "File is not loaded in Helix"))]
      [(or (equal? op "note") (equal? op "reveal"))
       (when (equal? op "reveal") (reveal request))
       (set-status! (hash-get request 'note))
       (reply #t)]
      [(not (equal? (hx.cx->current-file) (hash-get request 'path)))
       (fail "Focus this file in Helix before querying its language server")]
      [(equal? op "servers") (reply (map server-info (get-active-lsp-clients)))]
      [(equal? op "lsp")
       (send-lsp-command (hash-get request 'server) (hash-get request 'method)
                         (hash-get request 'params) reply)]
      [else (fail "Unsupported Helix request")])) )

(define (start-editor-rpc exchange check-draft)
  (define marker (env-var "PI_HELIX_RPC_SIGNAL"))
  (define (tick)
    (enqueue-thread-local-callback-with-delay 100 tick)
    (when (path-exists? marker)
      (for-each (lambda (request) (dispatch request exchange))
                (string->jsexpr (exchange (hash "action" "poll")))))
    (check-draft))
  (enqueue-thread-local-callback-with-delay 100 tick))
