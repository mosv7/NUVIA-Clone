from types import SimpleNamespace

import pytest

from app.models.adapters import generate_text, load_transformers


def test_local_qwen_safetensors_load_and_generate_on_cpu(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    monkeypatch.setenv("HF_HUB_DISABLE_TELEMETRY", "1")
    torch = pytest.importorskip("torch")
    transformers = pytest.importorskip("transformers")
    import tokenizers

    tokens = ["ok", "<|endoftext|>", *sorted(tokenizers.pre_tokenizers.ByteLevel.alphabet())]
    vocab = {token: index for index, token in enumerate(tokens)}
    tokenizer = transformers.Qwen2Tokenizer(vocab=vocab, merges=[])
    tokenizer.save_pretrained(tmp_path)
    model = transformers.Qwen2ForCausalLM(
        transformers.Qwen2Config(
            vocab_size=len(vocab),
            hidden_size=16,
            intermediate_size=32,
            num_hidden_layers=1,
            num_attention_heads=2,
            num_key_value_heads=1,
            max_position_embeddings=128,
            eos_token_id=tokenizer.eos_token_id,
            bos_token_id=1,
        )
    )
    # A tied score selects the first token. End the two-token continuation with EOS.
    with torch.no_grad():
        model.lm_head.weight.zero_()
    model.generation_config.forced_eos_token_id = tokenizer.eos_token_id
    model.save_pretrained(tmp_path)
    assert (tmp_path / "model.safetensors").is_file()
    manifest = SimpleNamespace(device="cpu", options={"dtype": "float32"})
    runtime = load_transformers(manifest, tmp_path)
    assert generate_text(manifest, runtime, "test", {"text": "test"}, max_new_tokens=2) == "ok"
