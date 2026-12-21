#!/bin/sh
case "$1" in
  notify)
    shift
    message=$(printf '%s' "$*" | tr -d '[:cntrl:]' | cut -c1-200)
    printf '\033]777;notify;cmux;%s\007\n' "$message"
    ;;
  browser)
    [ "$2" = open ] || exit 2
    case "$3" in
      http://localhost:*|http://127.0.0.1:*|https://localhost:*|https://127.0.0.1:*)
        printf '[cmux preview] %s\n' "$3" | tr -d '\033\007' ;;
      *) echo 'Expected http://localhost:PORT' >&2; exit 2 ;;
    esac
    ;;
  *) echo 'cmux notify MESSAGE | cmux browser open http://localhost:PORT' >&2; exit 2 ;;
esac
