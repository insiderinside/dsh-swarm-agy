# Swarm Agy (`dsh-swarm-agy`)

Plugin DSH hasil reverse-engineering `swarm_board` dari `/Users/promac/.local/bin/agy` yang menampilkan papan swarm Antigravity langsung di tab right sidebar (`Swarm Agy`).

## Fitur
- **Overview**: ringkasan rencana dan progres swarm (narator `view.json` / `view.html` atau builtin overview).
- **Board**: feed pesan `board.jsonl` real-time dengan filter channel dan chip `@mention`.
- **Members**: daftar anggota dari `members.json` beserta status (`Active`, `Waiting`, `Killed`), model, aktivitas transcript terakhir, jumlah unread, serta drawer detail (Responses, Mentions, Transcript) saat diklik.
- **Graph**: visualisasi interaktif relasi `@mention` antar agen dengan timeline replay.
- **Raw**: inspeksi mentah `members.json` dan `board.jsonl`.
- **Swarm Picker**: dropdown pemilih swarm dari `~/.dsh/brain/swarm/<swarmId>/` dan `~/.gemini/*/brain/*/.system_generated/swarm/`.
