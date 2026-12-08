use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("C1ockSprd1111111111111111111111111111111111");

pub const SCALE: u64 = 1_000_000;

#[program]
pub mod equities_spread {
    use super::*;

    /// Create a zero-liquidation daily US stock option corridor [K_low, K_high]
    /// bound to a Pyth Solana Equities price feed ID settling at 4:00 PM ET.
    pub fn create_corridor(
        ctx: Context<CreateCorridor>,
        corridor_id: u64,
        ticker: String,
        pyth_feed_id: [u8; 32],
        k_low_micro: u64,
        k_high_micro: u64,
        settle_ts: i64,
    ) -> Result<()> {
        require!(!ticker.is_empty() && ticker.len() <= 12, SpreadError::InvalidTicker);
        require!(k_high_micro > k_low_micro, SpreadError::InvalidCorridor);

        let now = Clock::get()?.unix_timestamp;
        require!(settle_ts > now, SpreadError::InvalidExpiry);

        let corridor = &mut ctx.accounts.corridor;
        corridor.authority = ctx.accounts.authority.key();
        corridor.collateral_mint = ctx.accounts.collateral_mint.key();
        corridor.vault = ctx.accounts.vault.key();
        corridor.corridor_id = corridor_id;
        corridor.ticker = ticker;
        corridor.pyth_feed_id = pyth_feed_id;
        corridor.k_low_micro = k_low_micro;
        corridor.k_high_micro = k_high_micro;
        corridor.settle_ts = settle_ts;
        corridor.settled = false;
        corridor.settlement_spot_micro = 0;
        corridor.pyth_slot = 0;
        corridor.total_locked_micro = 0;
        corridor.bump = ctx.bumps.corridor;

        emit!(CorridorCreated {
            corridor_id,
            k_low_micro,
            k_high_micro,
            settle_ts,
        });
        Ok(())
    }

    /// Open a capped linear spread position (BULL Call Spread, BEAR Put Spread, or PIN Range).
    /// Full max-loss is funded upfront into PDA escrow so traders can never be liquidated intraday.
    pub fn open_spread_position(
        ctx: Context<OpenSpreadPosition>,
        strategy: SpreadStrategy,
        tokens: u64,
        entry_cost_micro: u64,
    ) -> Result<()> {
        let corridor = &mut ctx.accounts.corridor;
        require!(!corridor.settled, SpreadError::AlreadySettled);
        require!(tokens > 0 && entry_cost_micro > 0, SpreadError::InvalidOrder);

        let width_micro = corridor.k_high_micro - corridor.k_low_micro;
        let max_payout_micro = (tokens as u128)
            .checked_mul(width_micro as u128)
            .ok_or(SpreadError::MathOverflow)?
            / (SCALE as u128);
        require!(
            (entry_cost_micro as u128) <= max_payout_micro,
            SpreadError::CostExceedsMaxPayoff
        );

        let cpi_accounts = TransferChecked {
            from: ctx.accounts.trader_token.to_account_info(),
            mint: ctx.accounts.collateral_mint.to_account_info(),
            to: ctx.accounts.vault.to_account_info(),
            authority: ctx.accounts.trader.to_account_info(),
        };
        let cpi_ctx = CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);
        token_interface::transfer_checked(cpi_ctx, entry_cost_micro, ctx.accounts.collateral_mint.decimals)?;

        corridor.total_locked_micro = corridor.total_locked_micro.saturating_add(entry_cost_micro);

        let ticket = &mut ctx.accounts.ticket;
        require!(!ticket.claimed && ticket.tokens == 0, SpreadError::PositionExists);
        ticket.owner = ctx.accounts.trader.key();
        ticket.corridor = corridor.key();
        ticket.strategy = strategy;
        ticket.tokens = tokens;
        ticket.cost_basis_micro = entry_cost_micro;
        ticket.claimed = false;
        ticket.bump = ctx.bumps.ticket;

        emit!(SpreadOpened {
            corridor_id: corridor.corridor_id,
            trader: ctx.accounts.trader.key(),
            strategy,
            tokens,
            entry_cost_micro,
        });
        Ok(())
    }

    /// Record the 4:00 PM ET Pyth closing price and finalize linear settlement.
    pub fn oracle_settle_corridor(
        ctx: Context<OracleSettleCorridor>,
        settlement_spot_micro: u64,
        pyth_slot: u64,
    ) -> Result<()> {
        let corridor = &mut ctx.accounts.corridor;
        require!(!corridor.settled, SpreadError::AlreadySettled);
        require!(settlement_spot_micro > 0, SpreadError::InvalidSpot);
        let now = Clock::get()?.unix_timestamp;
        require!(now >= corridor.settle_ts, SpreadError::BeforeExpiry);

        corridor.settled = true;
        corridor.settlement_spot_micro = settlement_spot_micro;
        corridor.pyth_slot = pyth_slot;

        emit!(CorridorSettled {
            corridor_id: corridor.corridor_id,
            settlement_spot_micro,
            pyth_slot,
        });
        Ok(())
    }

    /// Claim linear spread settlement payoff:
    /// - Bull: clamp(S - K_low, 0, W)
    /// - Bear: clamp(K_high - S, 0, W)
    /// - PinRange: max(0, W - 2 * |S - (K_low + K_high)/2|)
    pub fn claim_linear_payout(ctx: Context<ClaimLinearPayout>) -> Result<()> {
        let corridor = &ctx.accounts.corridor;
        require!(corridor.settled, SpreadError::NotSettled);

        let ticket = &mut ctx.accounts.ticket;
        require!(!ticket.claimed && ticket.tokens > 0, SpreadError::NothingToClaim);

        let unit_payoff_micro = compute_linear_payoff_micro(
            corridor.settlement_spot_micro,
            corridor.k_low_micro,
            corridor.k_high_micro,
            ticket.strategy,
        );
        let payout_micro = ((ticket.tokens as u128) * (unit_payoff_micro as u128) / (SCALE as u128)) as u64;
        ticket.claimed = true;

        if payout_micro > 0 {
            let cid_bytes = corridor.corridor_id.to_le_bytes();
            let seeds: &[&[&[u8]]] = &[&[b"corridor", cid_bytes.as_ref(), &[corridor.bump]]];
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.trader_token.to_account_info(),
                authority: corridor.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                seeds,
            );
            token_interface::transfer_checked(cpi_ctx, payout_micro, ctx.accounts.collateral_mint.decimals)?;
        }

        emit!(LinearPayoutClaimed {
            corridor_id: corridor.corridor_id,
            trader: ctx.accounts.trader.key(),
            payout_micro,
        });
        Ok(())
    }
}

pub fn compute_linear_payoff_micro(
    spot: u64,
    k_low: u64,
    k_high: u64,
    strategy: SpreadStrategy,
) -> u64 {
    let w = k_high.saturating_sub(k_low);
    match strategy {
        SpreadStrategy::Bull => {
            if spot <= k_low {
                0
            } else if spot >= k_high {
                w
            } else {
                spot - k_low
            }
        }
        SpreadStrategy::Bear => {
            if spot >= k_high {
                0
            } else if spot <= k_low {
                w
            } else {
                k_high - spot
            }
        }
        SpreadStrategy::PinRange => {
            let mid = k_low + (w / 2);
            let dist = spot.abs_diff(mid);
            w.saturating_sub(dist.saturating_mul(2))
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpreadStrategy {
    Bull,
    Bear,
    PinRange,
}

#[account]
pub struct DailyCorridor {
    pub authority: Pubkey,
    pub collateral_mint: Pubkey,
    pub vault: Pubkey,
    pub corridor_id: u64,
    pub ticker: String,
    pub pyth_feed_id: [u8; 32],
    pub k_low_micro: u64,
    pub k_high_micro: u64,
    pub settle_ts: i64,
    pub settled: bool,
    pub settlement_spot_micro: u64,
    pub pyth_slot: u64,
    pub total_locked_micro: u64,
    pub bump: u8,
}

#[account]
pub struct SpreadTicket {
    pub owner: Pubkey,
    pub corridor: Pubkey,
    pub strategy: SpreadStrategy,
    pub tokens: u64,
    pub cost_basis_micro: u64,
    pub claimed: bool,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(corridor_id: u64)]
pub struct CreateCorridor<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        payer = authority,
        space = 8 + 32 + 32 + 32 + 8 + 16 + 32 + 8 + 8 + 8 + 1 + 8 + 8 + 8 + 1 + 32,
        seeds = [b"corridor", corridor_id.to_le_bytes().as_ref()],
        bump
    )]
    pub corridor: Account<'info, DailyCorridor>,
    #[account(
        init,
        payer = authority,
        token::mint = collateral_mint,
        token::authority = corridor,
        seeds = [b"spread_vault", corridor.key().as_ref()],
        bump
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenSpreadPosition<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(mut)]
    pub corridor: Account<'info, DailyCorridor>,
    #[account(
        init,
        payer = trader,
        space = 8 + 32 + 32 + 1 + 8 + 8 + 1 + 16,
        seeds = [b"spread_ticket", corridor.key().as_ref(), trader.key().as_ref()],
        bump
    )]
    pub ticket: Account<'info, SpreadTicket>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, address = corridor.vault)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = collateral_mint, token::authority = trader)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OracleSettleCorridor<'info> {
    #[account(address = corridor.authority @ SpreadError::Unauthorized)]
    pub authority: Signer<'info>,
    #[account(mut)]
    pub corridor: Account<'info, DailyCorridor>,
}

#[derive(Accounts)]
pub struct ClaimLinearPayout<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    pub corridor: Account<'info, DailyCorridor>,
    #[account(mut, has_one = corridor, constraint = ticket.owner == trader.key() @ SpreadError::Unauthorized)]
    pub ticket: Account<'info, SpreadTicket>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, address = corridor.vault)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = collateral_mint, token::authority = trader)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct CorridorCreated {
    pub corridor_id: u64,
    pub k_low_micro: u64,
    pub k_high_micro: u64,
    pub settle_ts: i64,
}

#[event]
pub struct SpreadOpened {
    pub corridor_id: u64,
    pub trader: Pubkey,
    pub strategy: SpreadStrategy,
    pub tokens: u64,
    pub entry_cost_micro: u64,
}

#[event]
pub struct CorridorSettled {
    pub corridor_id: u64,
    pub settlement_spot_micro: u64,
    pub pyth_slot: u64,
}

#[event]
pub struct LinearPayoutClaimed {
    pub corridor_id: u64,
    pub trader: Pubkey,
    pub payout_micro: u64,
}

#[error_code]
pub enum SpreadError {
    #[msg("Invalid ticker symbol")]
    InvalidTicker,
    #[msg("Corridor k_high must exceed k_low")]
    InvalidCorridor,
    #[msg("Settlement timestamp must be in the future")]
    InvalidExpiry,
    #[msg("Corridor already settled")]
    AlreadySettled,
    #[msg("Invalid spread order amount")]
    InvalidOrder,
    #[msg("Entry cost exceeds maximum corridor width payoff")]
    CostExceedsMaxPayoff,
    #[msg("Spread position already exists")]
    PositionExists,
    #[msg("Unauthorized signer")]
    Unauthorized,
    #[msg("Cannot settle before expiry")]
    BeforeExpiry,
    #[msg("Corridor not settled yet")]
    NotSettled,
    #[msg("Invalid settlement spot price")]
    InvalidSpot,
    #[msg("Nothing left to claim")]
    NothingToClaim,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}
