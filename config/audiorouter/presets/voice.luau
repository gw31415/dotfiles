local kraken = "coreaudio:AppleUSBAudioEngine:Razer:Razer Kraken X USB:00000000:"
local micID = kraken .. "1"
-- 表示名、チャンネル数、LIMは virtual.toml で管理する。
local defaultMix = "AU WET"

local function physical(ctx, id)
    local d = ctx:device(id)
    if id == ctx.system.input or id == ctx.system.output then
        return d and not d.unavailable and ctx:device(d.resolvedId) or nil
    end
    return d
end

local function selectable(d)
    local uid = d.uid or d.id:gsub("^coreaudio:", "")
    return uid ~= "Koe_UID" and not uid:match("^dev%.amas%.audiorouter%.")
end

local function source(d)
    return selectable(d) and (d.maxInputChannels or 0) >= 1
end

local function safe(d)
    return selectable(d) and d.safeMonitor == true and (d.maxOutputChannels or 0) >= 1
end

local function monitor(ctx, p)
    local phones = physical(ctx, p.output_device)
    if not phones then return nil, "headphones_missing" end
    if not safe(phones) then return nil, phones.monitorReason or "headphones_unconfirmed" end
    return ctx:device(p.output_device)
end

local function micReady(ctx, p)
    local mic = physical(ctx, p.input_device)
    return mic and source(mic)
end

local function koeReady(ctx)
    local koe = ctx:device("coreaudio:Koe_UID")
    return koe and (koe.maxInputChannels or 0) >= 1 and (koe.maxOutputChannels or 0) >= 1
end

return {
    version = 1,
    title = "通話",
    params = function(ctx)
        local fields = {
            input_device = {
                type = "device", label = "マイク", direction = "input", order = -2,
                default = micID, accept = function(d) return d.id ~= ctx.system.input and source(d) end,
            },
            output_device = {
                type = "device", label = "モニター出力", direction = "output", order = -1,
                default = ctx.system.output,
                accept = function(d) return d.id == ctx.system.output or safe(d) end,
            },
            monitor_mode = {
                type = "enum", label = "Koe のモニター方式", default = "auto",
                options = {{id="auto",label="自動"},{id="shared",label="共有モニター"}},
            },
            mix_id = {
                type = "enum", label = "通話のミックス先", default = defaultMix, order = -3,
            },
            apps = {
                label = "音声を共有するアプリ", type = "multiselect", default = {},
                options = ctx.applications,
            },
            pitch = {
                label = "Pitch", group = "声質", order = 1, widget = "knob", visible = false,
                type = "number", unit = "st", min = -12, max = 12, step = 0.1, default = 0,
            },
            formant = {
                label = "Formant", group = "声質", order = 2, widget = "knob", visible = false,
                type = "number", unit = "st", min = -12, max = 12, step = 0.1, default = 0,
            },
            send_db = {
                label = "入力ゲイン", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = 0,
            },
            send_mute = { label = "入力をミュート", type = "boolean", default = false, visible = false },
            return_mute = { label = "出力をミュート", type = "boolean", default = false, visible = false },
            monitor_db = {
                label = "出力ゲイン", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = 0,
            },
        }
        local function mix(id, name, gain)
            fields[id .. "_db"] = {
                label = name .. "のゲイン", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = gain,
            }
            fields[id .. "_mute"] = { label = name .. "をミュート", type = "boolean", default = false, visible = false }
        end
        mix("pc_mix", "共有アプリ", 0)
        mix("voice_mix", "自分の声", 0)
        fields.voice_solo_db = table.clone(fields.voice_mix_db)
        fields.voice_solo_db.label = "通話のみの自分の声のゲイン"
        fields.voice_mix_db.label = "アプリ共有時の自分の声のゲイン"
        return fields
    end,
    form = function(ctx, p)
        local output, reason = monitor(ctx, p)
        local inputMessage
        if not micReady(ctx, p) then
            inputMessage = physical(ctx, p.input_device) and "入力にはマイクを選択してください" or "マイクが未接続です"
        elseif not output then
            inputMessage = reason == "headphones_missing" and "Macの出力機器が未接続です"
                or "自分の声を聞くには、Macの出力にイヤホンかヘッドホンを選択してください"
        end
        local hint
        local choices, available = {}, false
        for _, d in ipairs(ctx.virtualDevices) do
            if d.channels >= 2 then
                table.insert(choices, {id=d.id, label=d.name})
                if d.id == p.mix_id then available = true end
            end
        end
        if not available then
            table.insert(choices, {id=p.mix_id, label=p.mix_id .. "（利用不可）"})
        end
        local mixName = ctx:virtualName(p.mix_id) or p.mix_id
        local current = physical(ctx, ctx.system.input)
        if not koeReady(ctx) then
            hint = "Koe が見つかりません"
        elseif not current or current.name ~= mixName or selectable(current) then
            hint = "Macの「サウンド」＞「入力」で「" .. mixName .. "」を選択"
        end
        return {
            mix_id = {
                options = choices, enabled = #p.apps == 0,
                reason = #p.apps > 0 and "送出先を変える前に共有アプリの選択をすべて解除してください" or nil,
            },
            monitor_mode = { enabled = output ~= nil, reason = reason },
            input_device = { reason = inputMessage },
            apps = { reason = hint },
            return_mute = { enabled = output ~= nil, reason = reason },
            monitor_db = { enabled = output ~= nil, reason = reason },
        }
    end,
    build = function(ctx, p)
        local g = ctx:graph({ sample_rate = 48000, buffer = 15 })
        g:app_group(p.mix_id)
        local mix = g:virtual(p.mix_id)
        local stereoMix = false
        for _, d in ipairs(ctx.virtualDevices) do
            if d.id == mix and d.channels >= 2 then stereoMix = true end
        end
        local centered, stereo = {{1, 1}, {1, 2}}, {{1, 1}, {2, 2}}
        if stereoMix and #p.apps > 0 then
            local apps = g:bind("apps")
            local source = g:source("dev.amas.appcapture/selected", apps)
            g:route("pc_mix", source, mix, {
                channels = stereo, gain_db = g:bind("pc_mix_db"), mute = g:bind("pc_mix_mute"),
            })
        end
        if not micReady(ctx, p) then
            g:inactive("send","input_missing")
            return g
        end
        local output, reason = monitor(ctx, p)
        if not koeReady(ctx) then
            g:inactive("send", "processor_missing")
            return g
        end
        local fx = g:processor("voice_fx", {
            device = "Koe", uid = "Koe_UID",
            monitor = output and p.monitor_mode or "off",
            params = { pitch = g:bind("pitch"), formant = g:bind("formant") },
        })
        g:route("send", ctx:input("headset_mic", p.input_device), fx.playback, {
            channels = {{1, 1}}, gain_db = g:bind("send_db"), mute = g:bind("send_mute"),
        })
        if stereoMix then
            g:route("voice_mix", fx.capture, mix, {
                channels = centered, gain_db = g:bind(#p.apps > 0 and "voice_mix_db" or "voice_solo_db"),
                mute = g:bind("voice_mix_mute"),
            })
        else
            g:inactive("voice_mix","stereo_mix_unavailable")
        end
        if not output then
            g:inactive("return", reason)
            return g
        end
        g:route("return", fx.capture, ctx:output("headset_out", p.output_device), {
            channels = output.maxOutputChannels >= 2 and centered or {{1, 1}},
            gain_db = g:bind("monitor_db"), mute = g:bind("return_mute"),
        })
        return g
    end,
}
